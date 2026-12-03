"use server";

import { revalidatePath } from "next/cache";
import { createClient, requireSession } from "@/lib/supabase/server";
import { Pet, Customer, Species, AnnualMembership, Coupon, CustomerWithPets, CustomerStatsKPI, CustomerSegmentCounts } from "@/types/database";
import { getNextPetCode } from "@/lib/sequences";
import { isOrderActive, isMembershipVoided, isAnonymousCustomerName, isCustomerIncomplete, getBangkokTodayString, diffDaysBetweenDates } from "@/lib/order-utils";

export interface PetSearchResult extends Pet {
  customer?: Customer;
}

interface RawPetSearchRow extends Omit<Pet, "active_membership"> {
  customer?: Customer;
  active_membership?: AnnualMembership[];
  active_coupons?: Coupon[];
}

// คำนวณสถานะสมาชิกตามวันหมดอายุจริง (Asia/Bangkok)
function evaluateMembership(memberships?: AnnualMembership[]): AnnualMembership | null {
  // ไม่นับรอบสมาชิกที่ถูกยกเลิกจากการ Void บิล
  const validMemberships = (memberships || []).filter((m) => !isMembershipVoided(m));
  if (validMemberships.length === 0) return null;

  // เรียงลำดับเอาข้อมูลที่วันหมดอายุล่าสุดเป็นหลัก
  const sorted = [...validMemberships].sort(
    (a, b) => new Date(b.expire_date).getTime() - new Date(a.expire_date).getTime()
  );
  const latest = sorted[0];
  if (!latest || !latest.expire_date) return null;

  const todayStr = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Bangkok" }).format(new Date());
  const today = new Date(todayStr);
  const expireDate = new Date(latest.expire_date);

  const diffTime = expireDate.getTime() - today.getTime();
  const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

  let computedStatus: AnnualMembership["status"] = "ใช้งานได้";
  if (diffDays < 0) {
    computedStatus = "หมดอายุ";
  } else if (diffDays <= 30) {
    computedStatus = "ใกล้หมดอายุ";
  } else {
    computedStatus = "ใช้งานได้";
  }

  return {
    ...latest,
    status: computedStatus,
  };
}

export async function searchPetsAndCustomers(query: string): Promise<PetSearchResult[]> {
  await requireSession();
  if (!query || query.trim().length < 2) return [];

  const supabase = await createClient();
  const cleanQuery = query.trim();

  const { data: matchedCustomers } = await supabase
    .from("customers")
    .select("id")
    .or(`phone.ilike.%${cleanQuery}%,name.ilike.%${cleanQuery}%`);

  const customerIds = matchedCustomers?.map((c: { id: string }) => c.id) || [];

  let petFilter = `name.ilike.%${cleanQuery}%,pet_code.ilike.%${cleanQuery}%`;
  if (customerIds.length > 0) {
    petFilter += `,customer_id.in.(${customerIds.join(",")})`;
  }

  const { data, error } = await supabase
    .from("pets")
    .select(`
      *,
      customer:customers (
        id,
        name,
        phone,
        notes
      ),
      active_membership:annual_memberships (
        id,
        pet_id,
        member_code,
        fee,
        start_date,
        expire_date,
        status,
        payment_method
      ),
      active_coupons:coupons (
        id,
        pet_id,
        coupon_code,
        package_value,
        paid_amount,
        remaining_balance,
        status
      )
    `)
    .or(petFilter)
    .limit(10);

  if (error) {
    console.error("Search pets error:", error);
    return [];
  }

  return ((data as unknown as RawPetSearchRow[]) || []).map((item: RawPetSearchRow) => ({
    ...item,
    active_membership: evaluateMembership(item.active_membership),
    active_coupons: item.active_coupons?.filter((c: Coupon) => c.status === "ใช้งานได้" && c.remaining_balance > 0) || [],
  }));
}

export interface QuickCreatePetInput {
  customerName: string;
  customerPhone?: string;
  petName: string;
  species: Species;
  breed?: string;
  weightKg?: number | null;
}

export async function createQuickCustomerAndPet(
  input: QuickCreatePetInput
): Promise<{ success: boolean; pet?: PetSearchResult; error?: string }> {
  try {
    await requireSession();
    const supabase = await createClient();

    const trimmedCustName = input.customerName.trim();
    const trimmedPetName = input.petName.trim();
    const trimmedPhone = input.customerPhone?.trim() || null;

    if (!trimmedCustName || !trimmedPetName) {
      return { success: false, error: "กรุณากรอกชื่อลูกค้าและชื่อสัตว์เลี้ยง" };
    }

    // 1. ตรวจสอบว่ามีลูกค้าเดิมในระบบตามเบอร์โทรหรือไม่ เพื่อป้องกันการสร้างลูกค้าซ้ำซ้อน
    let customer: { id: string; name: string; phone: string | null } | null = null;
    let isNewCustomerCreated = false;

    if (trimmedPhone) {
      const { data: existingCust } = await supabase
        .from("customers")
        .select("id, name, phone")
        .eq("phone", trimmedPhone)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (existingCust) {
        customer = existingCust;
      }
    }

    if (!customer) {
      const { data: newCust, error: custError } = await supabase
        .from("customers")
        .insert({
          name: trimmedCustName,
          phone: trimmedPhone,
        })
        .select()
        .single();

      if (custError || !newCust) {
        return { success: false, error: custError?.message || "ไม่สามารถเพิ่มข้อมูลลูกค้าได้" };
      }
      customer = newCust;
      isNewCustomerCreated = true;
    }

    if (!customer) {
      return { success: false, error: "ไม่สามารถสร้างหรือค้นหาข้อมูลลูกค้าได้" };
    }
    const finalCustomer = customer;

    // 2. สร้างข้อมูลสัตว์เลี้ยง พร้อมระบบ Retry ป้องกัน Unique Key ชนกัน
    let pet = null;
    let petErrorMsg = "";

    for (let attempt = 0; attempt < 3; attempt++) {
      const petCode = await getNextPetCode(supabase);

      const { data: newPet, error: petError } = await supabase
        .from("pets")
        .insert({
          customer_id: finalCustomer.id,
          pet_code: petCode,
          name: trimmedPetName,
          species: input.species || "หมา",
          breed: input.breed?.trim() || null,
          weight_kg: input.weightKg || null,
        })
        .select()
        .single();

      if (!petError && newPet) {
        pet = newPet;
        break;
      }

      petErrorMsg = petError?.message || "ไม่สามารถเพิ่มข้อมูลสัตว์เลี้ยงได้";
      if (!petErrorMsg.includes("pets_pet_code_key") && !petErrorMsg.includes("duplicate key")) {
        break;
      }
    }

    if (!pet) {
      // หากเพิ่งสร้างลูกค้าใหม่แล้วสร้างสัตว์เลี้ยงไม่ผ่าน ให้ลบลูกค้าที่เพิ่งสร้างเพื่อไม่ให้เป็นขยะ
      if (isNewCustomerCreated) {
        await supabase.from("customers").delete().eq("id", finalCustomer.id);
      }
      return { success: false, error: petErrorMsg || "ไม่สามารถเพิ่มข้อมูลสัตว์เลี้ยงได้" };
    }

    const completePet: PetSearchResult = {
      ...pet,
      customer: finalCustomer,
      active_membership: null,
      active_coupons: [],
    };

    return { success: true, pet: completePet };
  } catch (err: unknown) {
    console.error("Create customer error:", err);
    const errorMessage = err instanceof Error ? err.message : "เกิดข้อผิดพลาด";
    return { success: false, error: errorMessage };
  }
}

export async function getPetById(petId: string): Promise<PetSearchResult | null> {
  await requireSession();
  if (!petId) return null;
  const supabase = await createClient();

  const { data, error } = await supabase
    .from("pets")
    .select(`
      *,
      customer:customers (
        id,
        name,
        phone,
        notes
      ),
      active_membership:annual_memberships (
        id,
        pet_id,
        member_code,
        fee,
        start_date,
        expire_date,
        status,
        payment_method
      ),
      active_coupons:coupons (
        id,
        pet_id,
        coupon_code,
        package_value,
        paid_amount,
        remaining_balance,
        status
      )
    `)
    .eq("id", petId)
    .single();

  if (error || !data) {
    return null;
  }

  const raw = data as unknown as RawPetSearchRow;
  return {
    ...raw,
    active_membership: evaluateMembership(raw.active_membership),
    active_coupons: raw.active_coupons?.filter((c: Coupon) => c.status === "ใช้งานได้" && c.remaining_balance > 0) || [],
  };
}

export async function getPetsByCustomerId(customerId: string): Promise<PetSearchResult[]> {
  await requireSession();
  if (!customerId) return [];
  const supabase = await createClient();

  const { data, error } = await supabase
    .from("pets")
    .select(`
      *,
      customer:customers (
        id,
        name,
        phone,
        notes
      ),
      active_membership:annual_memberships (
        id,
        pet_id,
        member_code,
        fee,
        start_date,
        expire_date,
        status,
        payment_method
      ),
      active_coupons:coupons (
        id,
        pet_id,
        coupon_code,
        package_value,
        paid_amount,
        remaining_balance,
        status
      )
    `)
    .eq("customer_id", customerId)
    .order("name", { ascending: true });

  if (error || !data) {
    return [];
  }

  const rawList = data as unknown as RawPetSearchRow[];
  return rawList.map((raw) => ({
    ...raw,
    active_membership: evaluateMembership(raw.active_membership),
    active_coupons: raw.active_coupons?.filter((c: Coupon) => c.status === "ใช้งานได้" && c.remaining_balance > 0) || [],
  }));
}

export interface CreateCustomerInput {
  name: string;
  phone?: string;
  notes?: string;
  petName?: string;
  species?: Species;
  breed?: string;
  weightKg?: number | null;
  healthNotes?: string;
}

export interface UpdateCustomerInput {
  name: string;
  phone?: string;
  notes?: string;
}

export interface CreatePetInput {
  customerId: string;
  name: string;
  species: Species;
  breed?: string;
  weightKg?: number | null;
  healthNotes?: string;
}

export interface UpdatePetInput {
  name: string;
  species: Species;
  breed?: string;
  weightKg?: number | null;
  healthNotes?: string;
}

export interface CustomerOrderHistory {
  id: string;
  order_number: string;
  order_date: string;
  order_type: string;
  service_description?: string | null;
  full_price: number;
  discount_text: string;
  net_paid: number;
  coupon_deducted: number;
  payment_method: string;
  status?: string;
  pet?: {
    id: string;
    name: string;
    species: Species;
    breed?: string | null;
  } | null;
}

export async function getCustomerStats(): Promise<CustomerStatsKPI> {
  await requireSession();
  const supabase = await createClient();

  const [
    { count: totalCustomers },
    { count: totalPets },
    { data: memberships },
    { data: activeCoupons }
  ] = await Promise.all([
    supabase.from("customers").select("*", { count: "exact", head: true }),
    supabase.from("pets").select("*", { count: "exact", head: true }),
    supabase.from("annual_memberships").select("pet_id, expire_date, status, payment_method"),
    supabase.from("coupons").select("remaining_balance, status").eq("status", "ใช้งานได้").gt("remaining_balance", 0),
  ]);

  const todayStr = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Bangkok" }).format(new Date());
  // นับจำนวนสัตว์เลี้ยงที่เป็นสมาชิกอยู่ (ไม่นับซ้ำกรณีต่ออายุ และไม่นับรอบที่ถูก Void)
  const activeMembershipsCount = new Set(
    (memberships || [])
      .filter((m) => !isMembershipVoided(m) && m.expire_date >= todayStr)
      .map((m) => m.pet_id)
  ).size;

  const validCoupons = activeCoupons || [];
  const activeCouponsCount = validCoupons.length;
  const totalCouponBalance = validCoupons.reduce((sum, c) => sum + Number(c.remaining_balance || 0), 0);

  return {
    totalCustomers: totalCustomers || 0,
    totalPets: totalPets || 0,
    activeMembershipsCount,
    activeCouponsCount,
    totalCouponBalance,
  };
}

export async function getCustomersList(options?: {
  search?: string;
  filter?: string;
  sort?: string;
}): Promise<{ success: boolean; customers: CustomerWithPets[]; segmentCounts?: CustomerSegmentCounts; error?: string }> {
  try {
    await requireSession();
    const supabase = await createClient();

    // 1. ดึงข้อมูลลูกค้าพร้อมสัตว์เลี้ยง, สมาชิก, คูปอง
    const { data: rawCustomers, error } = await supabase
      .from("customers")
      .select(`
        *,
        pets:pets (
          *,
          active_membership:annual_memberships (
            id,
            pet_id,
            member_code,
            fee,
            start_date,
            expire_date,
            status,
            payment_method
          ),
          active_coupons:coupons (
            id,
            pet_id,
            coupon_code,
            package_value,
            paid_amount,
            remaining_balance,
            status
          )
        )
      `)
      .order("name", { ascending: true });

    if (error) {
      console.error("getCustomersList error:", error);
      return { success: false, customers: [], error: error.message };
    }

    // 2. ดึงสรุปประวัติบิล (เฉพาะบิลที่ Active ไม่ถูก Void) เพื่อคำนวณจำนวนครั้งและวันที่มาล่าสุด
    const { data: orderStats } = await supabase
      .from("orders")
      .select("customer_id, order_date, order_type, service_description, discount_text")
      .order("order_date", { ascending: false });

    const orderCountMap: Record<string, number> = {};
    const lastOrderDateMap: Record<string, string> = {};
    const groomingCountMap: Record<string, number> = {};
    const lastGroomingDateMap: Record<string, string> = {};

    (orderStats || []).forEach((ord: {
      customer_id?: string | null;
      order_date?: string | null;
      order_type?: string | null;
      service_description?: string | null;
      discount_text?: string | null;
    }) => {
      if (!ord.customer_id || !isOrderActive(ord)) return;

      orderCountMap[ord.customer_id] = (orderCountMap[ord.customer_id] || 0) + 1;
      if (!lastOrderDateMap[ord.customer_id] && ord.order_date) {
        lastOrderDateMap[ord.customer_id] = ord.order_date;
      }

      if (ord.order_type === "grooming") {
        groomingCountMap[ord.customer_id] = (groomingCountMap[ord.customer_id] || 0) + 1;
        if (!lastGroomingDateMap[ord.customer_id] && ord.order_date) {
          lastGroomingDateMap[ord.customer_id] = ord.order_date;
        }
      }
    });

    const todayStr = getBangkokTodayString();

    // 3. Process customers and pets
    let processed: CustomerWithPets[] = (rawCustomers || []).map((c: any) => {
      const rawPets = (c.pets || []) as RawPetSearchRow[];
      const pets: Pet[] = rawPets.map((p) => ({
        ...p,
        active_membership: evaluateMembership(p.active_membership),
        active_coupons: p.active_coupons?.filter((cp: Coupon) => cp.status === "ใช้งานได้" && cp.remaining_balance > 0) || [],
      }));

      const lastGroomingDate = lastGroomingDateMap[c.id] || null;
      const daysSinceLastGrooming = lastGroomingDate
        ? Math.max(0, diffDaysBetweenDates(todayStr, lastGroomingDate))
        : null;

      return {
        id: c.id,
        name: c.name,
        phone: c.phone,
        notes: c.notes,
        created_at: c.created_at,
        updated_at: c.updated_at,
        pets,
        orderCount: orderCountMap[c.id] || 0,
        groomingCount: groomingCountMap[c.id] || 0,
        lastOrderDate: lastOrderDateMap[c.id] || null,
        lastGroomingDate,
        daysSinceLastGrooming,
      };
    });

    const hasActiveMem = (c: CustomerWithPets) =>
      c.pets.some((p) => p.active_membership && p.active_membership.status !== "หมดอายุ");

    const hasActiveCoupon = (c: CustomerWithPets) =>
      c.pets.some((p) => p.active_coupons && p.active_coupons.length > 0);

    const isCustomerLapsed45 = (c: CustomerWithPets) =>
      !isAnonymousCustomerName(c.name) &&
      c.daysSinceLastGrooming !== null &&
      c.daysSinceLastGrooming !== undefined &&
      c.daysSinceLastGrooming >= 45;

    const isMemberTarget = (c: CustomerWithPets) => {
      if (isAnonymousCustomerName(c.name)) return false;
      const visits = c.groomingCount || 0;
      return visits >= 2 && visits <= 4 && !hasActiveMem(c) && !hasActiveCoupon(c);
    };

    const isVipFullPrice = (c: CustomerWithPets) => {
      if (isAnonymousCustomerName(c.name)) return false;
      const visits = c.groomingCount || 0;
      return visits >= 5 && !hasActiveMem(c) && !hasActiveCoupon(c);
    };

    const segmentCounts: CustomerSegmentCounts = {
      all: processed.length,
      lapsed45: processed.filter(isCustomerLapsed45).length,
      memberTarget: processed.filter(isMemberTarget).length,
      vipFullPrice: processed.filter(isVipFullPrice).length,
      incomplete: processed.filter(isCustomerIncomplete).length,
    };

    // 4. Filter
    if (options?.filter) {
      const f = options.filter;
      if (f === "membership") {
        processed = processed.filter(hasActiveMem);
      } else if (f === "coupon") {
        processed = processed.filter(hasActiveCoupon);
      } else if (f === "dog") {
        processed = processed.filter((c) =>
          c.pets.some((p) => p.species === "หมา")
        );
      } else if (f === "cat") {
        processed = processed.filter((c) =>
          c.pets.some((p) => p.species === "แมว")
        );
      } else if (f === "lapsed45") {
        processed = processed.filter(isCustomerLapsed45);
      } else if (f === "member_target") {
        processed = processed.filter(isMemberTarget);
      } else if (f === "vip_full_price") {
        processed = processed.filter(isVipFullPrice);
      } else if (f === "incomplete") {
        processed = processed.filter(isCustomerIncomplete);
      }
    }

    // 5. Search
    if (options?.search && options.search.trim().length > 0) {
      const q = options.search.trim().toLowerCase();
      const qDigits = q.replace(/[^0-9]/g, "");

      processed = processed.filter((c) => {
        const nameMatch = c.name?.toLowerCase().includes(q);
        const phoneMatch = qDigits.length >= 2 && c.phone && c.phone.replace(/[^0-9]/g, "").includes(qDigits);
        const noteMatch = c.notes?.toLowerCase().includes(q);
        const petMatch = c.pets.some((p) => 
          p.name?.toLowerCase().includes(q) ||
          p.breed?.toLowerCase().includes(q) ||
          p.pet_code?.toLowerCase().includes(q)
        );
        return Boolean(nameMatch || phoneMatch || noteMatch || petMatch);
      });
    }

    // 6. Sort
    const sort = options?.sort || "name";
    if (sort === "name") {
      processed.sort((a, b) => a.name.localeCompare(b.name, "th"));
    } else if (sort === "latest") {
      processed.sort((a, b) => {
        const dateA = a.lastOrderDate || a.created_at;
        const dateB = b.lastOrderDate || b.created_at;
        return new Date(dateB).getTime() - new Date(dateA).getTime();
      });
    } else if (sort === "visits") {
      processed.sort((a, b) => {
        const diff = (b.groomingCount || 0) - (a.groomingCount || 0);
        if (diff !== 0) return diff;
        const orderDiff = (b.orderCount || 0) - (a.orderCount || 0);
        if (orderDiff !== 0) return orderDiff;
        const dateA = a.lastGroomingDate || a.lastOrderDate || "";
        const dateB = b.lastGroomingDate || b.lastOrderDate || "";
        return dateB.localeCompare(dateA);
      });
    } else if (sort === "pets_count") {
      processed.sort((a, b) => b.pets.length - a.pets.length);
    }

    return { success: true, customers: processed, segmentCounts };
  } catch (err: unknown) {
    console.error("getCustomersList exception:", err);
    return { success: false, customers: [], error: err instanceof Error ? err.message : "เกิดข้อผิดพลาด" };
  }
}

export async function getCustomerDetail(customerId: string): Promise<{
  success: boolean;
  customer?: CustomerWithPets;
  orders?: CustomerOrderHistory[];
  error?: string;
}> {
  try {
    await requireSession();
    if (!customerId) return { success: false, error: "ไม่พบรหัสลูกค้า" };
    const supabase = await createClient();

    const { data: customerData, error: custErr } = await supabase
      .from("customers")
      .select(`
        *,
        pets:pets (
          *,
          active_membership:annual_memberships (
            id,
            pet_id,
            member_code,
            fee,
            start_date,
            expire_date,
            status,
            payment_method
          ),
          active_coupons:coupons (
            id,
            pet_id,
            coupon_code,
            package_value,
            paid_amount,
            remaining_balance,
            status
          )
        )
      `)
      .eq("id", customerId)
      .single();

    if (custErr || !customerData) {
      return { success: false, error: "ไม่พบข้อมูลลูกค้า" };
    }

    const rawPets = (customerData.pets || []) as RawPetSearchRow[];
    const pets: Pet[] = rawPets.map((p) => ({
      ...p,
      active_membership: evaluateMembership(p.active_membership),
      active_coupons: p.active_coupons?.filter((cp: Coupon) => cp.status === "ใช้งานได้" && cp.remaining_balance > 0) || [],
    }));

    const { data: orderData } = await supabase
      .from("orders")
      .select(`
        id,
        order_number,
        order_date,
        order_type,
        service_description,
        full_price,
        discount_text,
        net_paid,
        coupon_deducted,
        payment_method,
        pet:pets (
          id,
          name,
          species,
          breed
        )
      `)
      .eq("customer_id", customerId)
      .order("order_date", { ascending: false })
      .order("created_at", { ascending: false })
      .limit(30);

    const orders: CustomerOrderHistory[] = ((orderData as unknown as CustomerOrderHistory[]) || []);

    const customer: CustomerWithPets = {
      id: customerData.id,
      name: customerData.name,
      phone: customerData.phone,
      notes: customerData.notes,
      created_at: customerData.created_at,
      updated_at: customerData.updated_at,
      pets,
      orderCount: orders.length,
      lastOrderDate: orders[0]?.order_date || null,
    };

    return { success: true, customer, orders };
  } catch (err: unknown) {
    console.error("getCustomerDetail error:", err);
    return { success: false, error: err instanceof Error ? err.message : "เกิดข้อผิดพลาด" };
  }
}

export async function createCustomer(input: CreateCustomerInput): Promise<{
  success: boolean;
  customerId?: string;
  error?: string;
}> {
  try {
    await requireSession();
    const supabase = await createClient();

    if (!input.name.trim()) {
      return { success: false, error: "กรุณาระบุชื่อลูกค้า" };
    }

    const { data: customer, error: custErr } = await supabase
      .from("customers")
      .insert({
        name: input.name.trim(),
        phone: input.phone?.trim() || null,
        notes: input.notes?.trim() || null,
      })
      .select()
      .single();

    if (custErr || !customer) {
      return { success: false, error: custErr?.message || "ไม่สามารถเพิ่มลูกค้าได้" };
    }

    if (input.petName?.trim()) {
      let petInserted = false;
      let petErrorMsg = "";

      for (let attempt = 0; attempt < 3; attempt++) {
        const petCode = await getNextPetCode(supabase);
        const { error: petErr } = await supabase.from("pets").insert({
          customer_id: customer.id,
          pet_code: petCode,
          name: input.petName.trim(),
          species: input.species || "หมา",
          breed: input.breed?.trim() || null,
          weight_kg: input.weightKg || null,
          health_notes: input.healthNotes?.trim() || null,
        });

        if (!petErr) {
          petInserted = true;
          break;
        }

        petErrorMsg = petErr.message;
        if (!petErrorMsg.includes("pets_pet_code_key") && !petErrorMsg.includes("duplicate key")) {
          break;
        }
      }

      if (!petInserted) {
        await supabase.from("customers").delete().eq("id", customer.id);
        return { success: false, error: petErrorMsg || "ไม่สามารถเพิ่มข้อมูลสัตว์เลี้ยงได้" };
      }
    }

    revalidatePath("/customers");
    revalidatePath("/pos");
    return { success: true, customerId: customer.id };
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : "เกิดข้อผิดพลาด" };
  }
}

export async function updateCustomer(
  customerId: string,
  input: UpdateCustomerInput
): Promise<{ success: boolean; error?: string }> {
  try {
    await requireSession();
    if (!customerId) return { success: false, error: "ไม่พบรหัสลูกค้า" };
    if (!input.name.trim()) return { success: false, error: "กรุณาระบุชื่อลูกค้า" };

    const supabase = await createClient();
    const { error } = await supabase
      .from("customers")
      .update({
        name: input.name.trim(),
        phone: input.phone?.trim() || null,
        notes: input.notes?.trim() || null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", customerId);

    if (error) {
      return { success: false, error: error.message };
    }

    revalidatePath("/customers");
    revalidatePath("/pos");
    return { success: true };
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : "เกิดข้อผิดพลาด" };
  }
}

export async function addPet(input: CreatePetInput): Promise<{
  success: boolean;
  petId?: string;
  error?: string;
}> {
  try {
    await requireSession();
    if (!input.customerId) return { success: false, error: "ไม่พบรหัสลูกค้า" };
    if (!input.name.trim()) return { success: false, error: "กรุณาระบุชื่อสัตว์เลี้ยง" };

    const supabase = await createClient();
    let pet = null;
    let petErrorMsg = "";

    for (let attempt = 0; attempt < 3; attempt++) {
      const petCode = await getNextPetCode(supabase);

      const { data: newPet, error } = await supabase
        .from("pets")
        .insert({
          customer_id: input.customerId,
          pet_code: petCode,
          name: input.name.trim(),
          species: input.species || "หมา",
          breed: input.breed?.trim() || null,
          weight_kg: input.weightKg || null,
          health_notes: input.healthNotes?.trim() || null,
        })
        .select()
        .single();

      if (!error && newPet) {
        pet = newPet;
        break;
      }

      petErrorMsg = error?.message || "ไม่สามารถเพิ่มสัตว์เลี้ยงได้";
      if (!petErrorMsg.includes("pets_pet_code_key") && !petErrorMsg.includes("duplicate key")) {
        break;
      }
    }

    if (!pet) {
      return { success: false, error: petErrorMsg || "ไม่สามารถเพิ่มสัตว์เลี้ยงได้" };
    }

    revalidatePath("/customers");
    revalidatePath("/pos");
    return { success: true, petId: pet.id };
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : "เกิดข้อผิดพลาด" };
  }
}

export async function updatePet(
  petId: string,
  input: UpdatePetInput
): Promise<{ success: boolean; error?: string }> {
  try {
    await requireSession();
    if (!petId) return { success: false, error: "ไม่พบรหัสสัตว์เลี้ยง" };
    if (!input.name.trim()) return { success: false, error: "กรุณาระบุชื่อสัตว์เลี้ยง" };

    const supabase = await createClient();
    const { error } = await supabase
      .from("pets")
      .update({
        name: input.name.trim(),
        species: input.species || "หมา",
        breed: input.breed?.trim() || null,
        weight_kg: input.weightKg || null,
        health_notes: input.healthNotes?.trim() || null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", petId);

    if (error) {
      return { success: false, error: error.message };
    }

    revalidatePath("/customers");
    revalidatePath("/pos");
    return { success: true };
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : "เกิดข้อผิดพลาด" };
  }
}

export async function deletePet(petId: string): Promise<{ success: boolean; error?: string }> {
  try {
    await requireSession();
    if (!petId) return { success: false, error: "ไม่พบรหัสสัตว์เลี้ยง" };
    const supabase = await createClient();

    // ตรวจสอบว่ามีบิลประวัติคำสั่งซื้อหรือไม่
    const { count: orderCount } = await supabase
      .from("orders")
      .select("*", { count: "exact", head: true })
      .eq("pet_id", petId);

    if (orderCount && orderCount > 0) {
      return {
        success: false,
        error: `ไม่สามารถลบสัตว์เลี้ยงนี้ได้ เนื่องจากมีประวัติบิลคำสั่งซื้อจำนวน ${orderCount} รายการในระบบ`,
      };
    }

    const { error } = await supabase.from("pets").delete().eq("id", petId);
    if (error) {
      return { success: false, error: error.message };
    }

    revalidatePath("/customers");
    revalidatePath("/pos");
    return { success: true };
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : "เกิดข้อผิดพลาด" };
  }
}

export async function deleteCustomer(customerId: string): Promise<{ success: boolean; error?: string }> {
  try {
    await requireSession();
    if (!customerId) return { success: false, error: "ไม่พบรหัสลูกค้า" };
    const supabase = await createClient();

    // ตรวจสอบว่ามีบิลประวัติคำสั่งซื้อหรือไม่
    const { count: orderCount } = await supabase
      .from("orders")
      .select("*", { count: "exact", head: true })
      .eq("customer_id", customerId);

    if (orderCount && orderCount > 0) {
      return {
        success: false,
        error: `ไม่สามารถลบลูกค้ารายนี้ได้ เนื่องจากมีประวัติบิลคำสั่งซื้อจำนวน ${orderCount} รายการในระบบ`,
      };
    }

    // ลบสัตว์เลี้ยงของลูกค้าก่อน
    await supabase.from("pets").delete().eq("customer_id", customerId);

    const { error } = await supabase.from("customers").delete().eq("id", customerId);
    if (error) {
      return { success: false, error: error.message };
    }

    revalidatePath("/customers");
    revalidatePath("/pos");
    return { success: true };
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : "เกิดข้อผิดพลาด" };
  }
}

export interface PetMergeMapping {
  sourcePetId: string;
  targetPetId: string;
}

export interface MergeCustomersInput {
  sourceCustomerId: string;
  targetCustomerId: string;
  petMappings?: PetMergeMapping[];
  mergedPhone?: string | null;
  mergedNotes?: string | null;
}

export interface MergeCustomersResult {
  success: boolean;
  movedPetsCount?: number;
  mergedPetsCount?: number;
  movedOrdersCount?: number;
  error?: string;
}

/**
 * รวมข้อมูลลูกค้าซ้ำ: ย้ายสัตว์เลี้ยง, สมาชิก, คูปอง และประวัติบิลทั้งหมดจากลูกค้าต้นทาง (source)
 * ไปรวมไว้ที่ลูกค้าปลายทาง (target) แล้วลบ record ต้นทางออกอย่างปลอดภัย
 */
export async function mergeCustomers(input: MergeCustomersInput): Promise<MergeCustomersResult> {
  try {
    await requireSession();
    const { sourceCustomerId, targetCustomerId } = input;
    if (!sourceCustomerId || !targetCustomerId) {
      return { success: false, error: "กรุณาเลือกลูกค้าต้นทางและปลายทางให้ครบถ้วน" };
    }
    if (sourceCustomerId === targetCustomerId) {
      return { success: false, error: "ไม่สามารถรวมลูกค้ารายเดียวกันได้" };
    }

    const supabase = await createClient();
    const now = new Date().toISOString();

    const [{ data: sourceCustomer, error: srcErr }, { data: targetCustomer, error: tgtErr }] =
      await Promise.all([
        supabase
          .from("customers")
          .select("id, name, phone, notes, pets:pets(id, name)")
          .eq("id", sourceCustomerId)
          .single(),
        supabase
          .from("customers")
          .select("id, name, phone, notes, pets:pets(id, name)")
          .eq("id", targetCustomerId)
          .single(),
      ]);

    if (srcErr || !sourceCustomer) {
      return { success: false, error: "ไม่พบข้อมูลลูกค้าฝั่งที่จะถูกยุบรวม" };
    }
    if (tgtErr || !targetCustomer) {
      return { success: false, error: "ไม่พบข้อมูลลูกค้าหลักปลายทาง" };
    }

    const sourcePets = (sourceCustomer.pets || []) as Array<{ id: string; name: string }>;
    const targetPets = (targetCustomer.pets || []) as Array<{ id: string; name: string }>;
    const sourcePetIdSet = new Set(sourcePets.map((p) => p.id));
    const targetPetIdSet = new Set(targetPets.map((p) => p.id));

    // ตรวจสอบความถูกต้องของการจับคู่สัตว์เลี้ยงซ้ำ
    const validMappings: PetMergeMapping[] = [];
    const seenSourcePetIds = new Set<string>();
    for (const m of input.petMappings || []) {
      if (!m.sourcePetId || !m.targetPetId) continue;
      if (!sourcePetIdSet.has(m.sourcePetId) || !targetPetIdSet.has(m.targetPetId)) {
        return { success: false, error: "ข้อมูลการจับคู่สัตว์เลี้ยงไม่ถูกต้อง" };
      }
      if (seenSourcePetIds.has(m.sourcePetId)) {
        return { success: false, error: "พบการเลือกสัตว์เลี้ยงต้นทางซ้ำกัน" };
      }
      seenSourcePetIds.add(m.sourcePetId);
      validMappings.push(m);
    }

    // นับจำนวนบิลทั้งหมดที่จะถูกย้ายจากลูกค้าต้นทาง
    const { count: ordersToMoveCount } = await supabase
      .from("orders")
      .select("*", { count: "exact", head: true })
      .eq("customer_id", sourceCustomerId);

    // 1. รวมสัตว์เลี้ยงที่ระบุว่าซ้ำกัน (ย้าย orders, annual_memberships, coupons -> targetPetId แล้วลบ sourcePetId)
    for (const mapping of validMappings) {
      const { error: moveOrdersByPetErr } = await supabase
        .from("orders")
        .update({
          pet_id: mapping.targetPetId,
          customer_id: targetCustomerId,
          updated_at: now,
        })
        .eq("pet_id", mapping.sourcePetId);

      if (moveOrdersByPetErr) {
        return { success: false, error: `ย้ายประวัติบิลของสัตว์เลี้ยงไม่สำเร็จ: ${moveOrdersByPetErr.message}` };
      }

      const { error: moveMemErr } = await supabase
        .from("annual_memberships")
        .update({ pet_id: mapping.targetPetId })
        .eq("pet_id", mapping.sourcePetId);

      if (moveMemErr) {
        return { success: false, error: `ย้ายข้อมูลสมาชิกรายปีไม่สำเร็จ: ${moveMemErr.message}` };
      }

      const { error: moveCouponErr } = await supabase
        .from("coupons")
        .update({ pet_id: mapping.targetPetId })
        .eq("pet_id", mapping.sourcePetId);

      if (moveCouponErr) {
        return { success: false, error: `ย้ายข้อมูลคูปองไม่สำเร็จ: ${moveCouponErr.message}` };
      }

      const { error: delPetErr } = await supabase
        .from("pets")
        .delete()
        .eq("id", mapping.sourcePetId);

      if (delPetErr) {
        return { success: false, error: `ลบข้อมูลสัตว์เลี้ยงซ้ำไม่สำเร็จ: ${delPetErr.message}` };
      }
    }

    // 2. ย้ายสัตว์เลี้ยงตัวที่เหลือของ source ไปอยู่บ้าน target
    const remainingSourcePets = sourcePets.filter((p) => !seenSourcePetIds.has(p.id));
    if (remainingSourcePets.length > 0) {
      const { error: movePetsErr } = await supabase
        .from("pets")
        .update({
          customer_id: targetCustomerId,
          updated_at: now,
        })
        .eq("customer_id", sourceCustomerId);

      if (movePetsErr) {
        return { success: false, error: `ย้ายสัตว์เลี้ยงไม่สำเร็จ: ${movePetsErr.message}` };
      }
    }

    // 3. ย้ายบิลทั้งหมดของ source (รวมถึงบิลที่ pet_id เป็น null เช่น บิลขายปลีก) มาที่ target
    const { error: moveAllOrdersErr } = await supabase
      .from("orders")
      .update({
        customer_id: targetCustomerId,
        updated_at: now,
      })
      .eq("customer_id", sourceCustomerId);

    if (moveAllOrdersErr) {
      return { success: false, error: `ย้ายประวัติบิลไม่สำเร็จ: ${moveAllOrdersErr.message}` };
    }

    // 4. อัปเดตเบอร์โทรและหมายเหตุของลูกค้าหลัก
    const finalPhone =
      input.mergedPhone !== undefined
        ? input.mergedPhone?.trim() || null
        : targetCustomer.phone?.trim() || sourceCustomer.phone?.trim() || null;

    let finalNotes: string | null;
    if (input.mergedNotes !== undefined) {
      finalNotes = input.mergedNotes?.trim() || null;
    } else {
      const tgtNote = targetCustomer.notes?.trim() || "";
      const srcNote = sourceCustomer.notes?.trim() || "";
      if (tgtNote && srcNote && tgtNote !== srcNote) {
        finalNotes = `${tgtNote} | ${srcNote}`;
      } else {
        finalNotes = tgtNote || srcNote || null;
      }
    }

    const { error: updateTargetErr } = await supabase
      .from("customers")
      .update({
        phone: finalPhone,
        notes: finalNotes,
        updated_at: now,
      })
      .eq("id", targetCustomerId);

    if (updateTargetErr) {
      return { success: false, error: `อัปเดตข้อมูลลูกค้าหลักไม่สำเร็จ: ${updateTargetErr.message}` };
    }

    // 5. ตรวจสอบความปลอดภัยก่อนลบ record ลูกค้าต้นทาง (ต้องไม่มี pets และ orders เหลือค้าง)
    const [{ count: leftoverPets }, { count: leftoverOrders }] = await Promise.all([
      supabase.from("pets").select("*", { count: "exact", head: true }).eq("customer_id", sourceCustomerId),
      supabase.from("orders").select("*", { count: "exact", head: true }).eq("customer_id", sourceCustomerId),
    ]);

    if ((leftoverPets || 0) > 0 || (leftoverOrders || 0) > 0) {
      return {
        success: false,
        error: `ยังไม่สามารถลบข้อมูลลูกค้าต้นทางได้ เนื่องจากยังเหลือข้อมูลค้างอยู่ (${leftoverPets || 0} สัตว์เลี้ยง, ${leftoverOrders || 0} บิล)`,
      };
    }

    const { error: delCustomerErr } = await supabase
      .from("customers")
      .delete()
      .eq("id", sourceCustomerId);

    if (delCustomerErr) {
      return { success: false, error: `ลบข้อมูลลูกค้าต้นทางไม่สำเร็จ: ${delCustomerErr.message}` };
    }

    revalidatePath("/customers");
    revalidatePath("/pos");
    revalidatePath("/orders");
    revalidatePath("/coupons");

    return {
      success: true,
      movedPetsCount: remainingSourcePets.length,
      mergedPetsCount: validMappings.length,
      movedOrdersCount: ordersToMoveCount || 0,
    };
  } catch (err: unknown) {
    console.error("mergeCustomers exception:", err);
    return { success: false, error: err instanceof Error ? err.message : "เกิดข้อผิดพลาดในการรวมลูกค้า" };
  }
}

