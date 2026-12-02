import ngeohash from 'ngeohash';
import bcrypt from 'bcryptjs';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

// Deterministic PRNG (Mulberry32)
function createRng(seed = 20261129) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function formatHm(date) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).format(date);
}

const AREAS = [
  { key: 'lien_chieu', name: 'Hòa Khánh · Liên Chiểu', lat: 16.052, lng: 108.1615 },
  { key: 'hai_chau', name: 'Trung tâm · Hải Châu', lat: 16.0678, lng: 108.2208 },
  { key: 'son_tra', name: 'Biển Mỹ Khê · Sơn Trà', lat: 16.0615, lng: 108.2455 },
  { key: 'thanh_khe', name: 'Thanh Khê · Điện Biên Phủ', lat: 16.0652, lng: 108.1875 }
];

const DEMO_PARTNERS = [
  {
    userId: 'demo-partner-user-01',
    partnerId: 'demo-partner-01',
    email: 'demo.bakery1@foodsaver.vn',
    businessName: 'Tiệm Bánh Mì Phố Cổ Hòa Khánh',
    businessType: 'BAKERY',
    areaKey: 'lien_chieu',
    lat: 16.0555,
    lng: 108.1652,
    address: '142 Tôn Đức Thắng, Hòa Khánh Bắc, Liên Chiểu, Đà Nẵng',
    phone: '02363811001'
  },
  {
    userId: 'demo-partner-user-02',
    partnerId: 'demo-partner-02',
    email: 'demo.chay1@foodsaver.vn',
    businessName: 'Bếp Chay An Lạc · Liên Chiểu',
    businessType: 'RESTAURANT',
    areaKey: 'lien_chieu',
    lat: 16.0532,
    lng: 108.1628,
    address: '88 Hoàng Minh Thảo, Hòa Khánh Nam, Liên Chiểu, Đà Nẵng',
    phone: '02363811002'
  },
  {
    userId: 'demo-partner-user-03',
    partnerId: 'demo-partner-03',
    email: 'demo.comga1@foodsaver.vn',
    businessName: 'Quán Cơm Gà & Món Nóng Bến Thành ĐN',
    businessType: 'RESTAURANT',
    areaKey: 'lien_chieu',
    lat: 16.0568,
    lng: 108.1684,
    address: '215 Nguyễn Lương Bằng, Liên Chiểu, Đà Nẵng',
    phone: '02363811003'
  },
  {
    userId: 'demo-partner-user-04',
    partnerId: 'demo-partner-04',
    email: 'demo.bakery2@foodsaver.vn',
    businessName: 'Artisan Croissant & Pastry Hải Châu',
    businessType: 'BAKERY',
    areaKey: 'hai_chau',
    lat: 16.0685,
    lng: 108.2195,
    address: '54 Lê Duẩn, Thạch Thang, Hải Châu, Đà Nẵng',
    phone: '02363811004'
  },
  {
    userId: 'demo-partner-user-05',
    partnerId: 'demo-partner-05',
    email: 'demo.chay2@foodsaver.vn',
    businessName: 'Thiền Tâm Vegetarian Kitchen',
    businessType: 'RESTAURANT',
    areaKey: 'hai_chau',
    lat: 16.0642,
    lng: 108.216,
    address: '112 Nguyễn Chí Thanh, Hải Châu, Đà Nẵng',
    phone: '02363811005'
  },
  {
    userId: 'demo-partner-user-06',
    partnerId: 'demo-partner-06',
    email: 'demo.grocery1@foodsaver.vn',
    businessName: 'GreenMart Tiện Lợi Thanh Khê',
    businessType: 'CONVENIENCE_STORE',
    areaKey: 'thanh_khe',
    lat: 16.0645,
    lng: 108.1885,
    address: '320 Điện Biên Phủ, Thanh Khê, Đà Nẵng',
    phone: '02363811006'
  },
  {
    userId: 'demo-partner-user-07',
    partnerId: 'demo-partner-07',
    email: 'demo.drinks1@foodsaver.vn',
    businessName: 'Trà Trái Cây & Sinh Tố BonBon',
    businessType: 'OTHER',
    areaKey: 'thanh_khe',
    lat: 16.0612,
    lng: 108.179,
    address: '75 Hà Huy Tập, Thanh Khê, Đà Nẵng',
    phone: '02363811007'
  },
  {
    userId: 'demo-partner-user-08',
    partnerId: 'demo-partner-08',
    email: 'demo.fruit1@foodsaver.vn',
    businessName: 'Vườn Trái Cây Sạch Sơn Trà',
    businessType: 'SUPERMARKET',
    areaKey: 'son_tra',
    lat: 16.0622,
    lng: 108.2442,
    address: '198 Võ Văn Kiệt, Sơn Trà, Đà Nẵng',
    phone: '02363811008'
  },
  {
    userId: 'demo-partner-user-09',
    partnerId: 'demo-partner-09',
    email: 'demo.night1@foodsaver.vn',
    businessName: 'Bếp Đêm Đà Thành (Ca Khuya)',
    businessType: 'RESTAURANT',
    areaKey: 'hai_chau',
    lat: 16.0695,
    lng: 108.2225,
    address: '21 Bạch Đằng, Hải Châu, Đà Nẵng',
    phone: '02363811009'
  },
  {
    userId: 'demo-partner-user-10',
    partnerId: 'demo-partner-10',
    email: 'demo.newbie@foodsaver.vn',
    businessName: 'Tiệm Bánh Mới Khai Trương (Ít Lịch Sử)',
    businessType: 'BAKERY',
    areaKey: 'lien_chieu',
    lat: 16.054,
    lng: 108.164,
    address: '99 Ngô Sĩ Liên, Liên Chiểu, Đà Nẵng',
    phone: '02363811010'
  },
  {
    userId: 'demo-partner-user-11',
    partnerId: 'demo-partner-11',
    email: 'demo.far@foodsaver.vn',
    businessName: 'Tiệm Cơm Biển Xa (Ngoài bán kính 3km)',
    businessType: 'RESTAURANT',
    areaKey: 'son_tra',
    lat: 16.0825,
    lng: 108.2485,
    address: '410 Hoàng Sa, Thọ Quang, Sơn Trà, Đà Nẵng',
    phone: '02363811011'
  },
  {
    userId: 'demo-partner-user-12',
    partnerId: 'demo-partner-12',
    email: 'demo.bakery3@foodsaver.vn',
    businessName: 'Lò Bánh Ngọt Bơ Pháp Sông Hàn',
    businessType: 'BAKERY',
    areaKey: 'hai_chau',
    lat: 16.066,
    lng: 108.221,
    address: '89 Trần Phú, Hải Châu, Đà Nẵng',
    phone: '02363811012'
  }
];

const DEMO_BUYERS = [
  {
    id: 'demo-buyer-01',
    email: 'persona.bakery@foodsaver.vn',
    fullName: 'Minh Anh (Tín đồ Bánh ngọt)',
    phone: '0905111222',
    lat: 16.052,
    lng: 108.1615,
    address: '120 Hoàng Minh Thảo, Liên Chiểu, Đà Nẵng',
    prefs: {
      preferredCategories: ['BAKERY', 'DRINKS'],
      preferVegetarian: false,
      strictVegetarian: false,
      allergens: [],
      defaultRadiusKm: 4,
      maxBudgetVnd: 80000,
      travelMode: 'DRIVING'
    }
  },
  {
    id: 'demo-buyer-02',
    email: 'persona.vegan@foodsaver.vn',
    fullName: 'Thanh Trúc (Ăn chay & Dị ứng đậu phộng)',
    phone: '0905333444',
    lat: 16.052,
    lng: 108.1615,
    address: '120 Hoàng Minh Thảo, Liên Chiểu, Đà Nẵng',
    prefs: {
      preferredCategories: ['COOKED_MEAL', 'FRUITS'],
      preferVegetarian: true,
      strictVegetarian: true,
      allergens: ['peanut'],
      defaultRadiusKm: 5,
      maxBudgetVnd: 80000,
      travelMode: 'DRIVING'
    }
  },
  {
    id: 'demo-buyer-03',
    email: 'persona.new@foodsaver.vn',
    fullName: 'Tuấn Kiệt (Khách mới chưa lịch sử)',
    phone: '0905555666',
    lat: 16.0678,
    lng: 108.2208,
    address: '54 Lê Duẩn, Hải Châu, Đà Nẵng',
    prefs: {
      preferredCategories: [],
      preferVegetarian: false,
      strictVegetarian: false,
      allergens: [],
      defaultRadiusKm: 5,
      maxBudgetVnd: null,
      travelMode: 'DRIVING'
    }
  }
];

const IMAGES_BY_CAT = {
  BAKERY: [
    'https://images.unsplash.com/photo-1555507036-ab1f4038808a?w=800',
    'https://images.unsplash.com/photo-1509440159596-0249088772ff?w=800',
    'https://images.unsplash.com/photo-1586444248902-2f64eddc13df?w=800'
  ],
  COOKED_MEAL: [
    'https://images.unsplash.com/photo-1546069901-ba9599a7e63c?w=800',
    'https://images.unsplash.com/photo-1512621776951-a57141f2eefd?w=800',
    'https://images.unsplash.com/photo-1603133872878-684f208fb84b?w=800'
  ],
  DRINKS: [
    'https://images.unsplash.com/photo-1544145945-f90425340c7e?w=800',
    'https://images.unsplash.com/photo-1556679343-c7306c1976bc?w=800'
  ],
  FRUITS: [
    'https://images.unsplash.com/photo-1610832958506-aa56368176cf?w=800',
    'https://images.unsplash.com/photo-1519996529931-28324d5a630e?w=800'
  ],
  GROCERIES: [
    'https://images.unsplash.com/photo-1542838132-92c53300491e?w=800'
  ]
};

export async function seedDemoDataset(options = {}) {
  const referenceNow = options.now ? new Date(options.now) : new Date(process.env.DEMO_NOW || Date.now());
  const rng = createRng(Number(process.env.DEMO_SEED || 20261129));
  const passwordHash = await bcrypt.hash('Admin@123456', 10);

  // Ensure active fee rule 10%
  const existingFee = await prisma.feeRule.findFirst({ where: { isActive: true } });
  if (!existingFee) {
    await prisma.feeRule.create({
      data: {
        id: 'demo-fee-rule-10',
        name: 'Phí dịch vụ nền tảng mặc định (10%)',
        feeType: 'PERCENTAGE',
        percentage: 10.0,
        isActive: true
      }
    });
  }

  // Ensure platform revenue & escrow ledger accounts exist
  for (const acc of [
    { code: 'platform_revenue', type: 'PLATFORM_REVENUE', name: 'Doanh thu phí dịch vụ nền tảng FoodSaver' },
    { code: 'escrow', type: 'ESCROW', name: 'Tài khoản ký quỹ giữ hộ (Escrow)' },
    { code: 'gateway_clearing', type: 'GATEWAY_CLEARING', name: 'Tài khoản thanh toán cổng Gateway' }
  ]) {
    await prisma.ledgerAccount.upsert({
      where: { code: acc.code },
      update: {},
      create: { code: acc.code, type: acc.type, name: acc.name, currency: 'VND', balance: 0 }
    });
  }

  // 1. Upsert 12 Verified Partners
  for (const p of DEMO_PARTNERS) {
    await prisma.user.upsert({
      where: { email: p.email },
      update: { fullName: p.businessName, status: 'ACTIVE', emailVerified: true },
      create: {
        id: p.userId,
        email: p.email,
        password: passwordHash,
        fullName: p.businessName,
        phone: p.phone,
        role: 'USER',
        status: 'ACTIVE',
        emailVerified: true
      }
    });

    await prisma.partnerProfile.upsert({
      where: { id: p.partnerId },
      update: {
        businessName: p.businessName,
        verificationStatus: 'VERIFIED',
        isOpen: true,
        lat: p.lat,
        lng: p.lng,
        geohash: ngeohash.encode(p.lat, p.lng, 7),
        timezone: 'Asia/Ho_Chi_Minh',
        defaultFloorRatio: 0.5,
        defaultDiscountStep: 5000
      },
      create: {
        id: p.partnerId,
        userId: p.userId,
        businessName: p.businessName,
        businessLicenseNo: `DN-${p.partnerId.slice(-2)}2026`,
        businessLicenseUrl: 'https://images.unsplash.com/photo-1607604276583-eef5d076aa5f?w=800',
        foodSafetyCertUrl: 'https://images.unsplash.com/photo-1589829545856-d10d557cf95f?w=800',
        businessType: p.businessType,
        verificationStatus: 'VERIFIED',
        address: p.address,
        lat: p.lat,
        lng: p.lng,
        geohash: ngeohash.encode(p.lat, p.lng, 7),
        phone: p.phone,
        isOpen: true,
        timezone: 'Asia/Ho_Chi_Minh',
        defaultFloorRatio: 0.5,
        defaultDiscountStep: 5000
      }
    });

    await prisma.partnerWallet.upsert({
      where: { partnerId: p.partnerId },
      update: {},
      create: { partnerId: p.partnerId, availableBalance: 0, pendingBalance: 0 }
    });
  }

  // Also ensure existing test partner@foodsaver.vn has a clean demo listing near Liên Chiểu or Hải Châu
  const existingMainPartner = await prisma.partnerProfile.findFirst({
    where: { user: { email: 'partner@foodsaver.vn' } }
  });

  // 2. Upsert 3 Buyer Personas + Preferences + Follows
  for (const b of DEMO_BUYERS) {
    await prisma.user.upsert({
      where: { email: b.email },
      update: { fullName: b.fullName, address: b.address, status: 'ACTIVE', emailVerified: true },
      create: {
        id: b.id,
        email: b.email,
        password: passwordHash,
        fullName: b.fullName,
        phone: b.phone,
        address: b.address,
        role: 'USER',
        status: 'ACTIVE',
        emailVerified: true
      }
    });

    await prisma.userProfile.upsert({
      where: { userId: b.id },
      update: { defaultLat: b.lat, defaultLng: b.lng, address: b.address },
      create: {
        userId: b.id,
        fullName: b.fullName,
        phone: b.phone,
        defaultLat: b.lat,
        defaultLng: b.lng,
        address: b.address
      }
    });

    await prisma.userPreference.upsert({
      where: { userId: b.id },
      update: b.prefs,
      create: { userId: b.id, ...b.prefs }
    });
  }

  // Buyer 1 follows Demo Bakery 1 & 2
  for (const pid of ['demo-partner-01', 'demo-partner-04']) {
    await prisma.partnerFollow.upsert({
      where: { userId_partnerId: { userId: 'demo-buyer-01', partnerId: pid } },
      update: {},
      create: { userId: 'demo-buyer-01', partnerId: pid, notifyNewListing: true }
    });
  }
  // Buyer 2 follows Chay An Lạc
  await prisma.partnerFollow.upsert({
    where: { userId_partnerId: { userId: 'demo-buyer-02', partnerId: 'demo-partner-02' } },
    update: {},
    create: { userId: 'demo-buyer-02', partnerId: 'demo-partner-02', notifyNewListing: true }
  });

  // 3. Create Special Canonical Demo Listings (matching Spec 1.2, 2.1, 3.1, 4.2, 6.1)
  const addMin = (m) => new Date(referenceNow.getTime() + m * 60000);
  const subMin = (m) => new Date(referenceNow.getTime() - m * 60000);

  const canonicalListings = [
    // Spec 3.1 & 6.1: 12 bánh @ 30.000đ, floor 24.000đ, step 5.000đ, 90 mins remaining
    {
      id: 'demo-list-bakery-12',
      partnerId: 'demo-partner-01',
      title: 'Combo 2 Bánh Croissant Bơ Pháp & Bánh Mì Sữa',
      description: 'Bánh nướng mới lúc 14:00, còn giòn thơm. Phù hợp ăn nhẹ hoặc bữa sáng hôm sau.',
      category: 'BAKERY',
      originalPrice: 65000,
      discountPrice: 30000,
      floorPrice: 24000,
      discountStep: 5000,
      quantity: 12,
      initialQuantity: 12,
      unit: 'phần',
      pickupStartTime: subMin(30),
      pickupEndTime: addMin(90),
      expiryAt: addMin(150),
      isVegetarianVerified: true,
      allergenInfo: { verified: true, freeFrom: ['peanut', 'shellfish'], contains: ['gluten', 'dairy'], crossContaminationRisk: false },
      status: 'EXPIRING_SOON',
      urgencyScore: 0.72,
      wasteRisk: 'HIGH',
      imageUrls: [IMAGES_BY_CAT.BAKERY[0]]
    },
    // Spec 4.2 Lot A: Cơm nấm chay 39.000đ x 3, vegetarian verified, peanut-free verified
    {
      id: 'demo-list-veg-a',
      partnerId: 'demo-partner-02',
      title: 'Cơm Nấm Đông Cô Kho Tiêu Chay',
      description: 'Cơm gạo dẻo cùng nấm đông cô, đậu hũ non và rau củ luộc thanh đạm.',
      category: 'COOKED_MEAL',
      originalPrice: 68000,
      discountPrice: 39000,
      floorPrice: 25000,
      discountStep: 5000,
      quantity: 3,
      initialQuantity: 5,
      unit: 'phần',
      pickupStartTime: subMin(20),
      pickupEndTime: addMin(65),
      expiryAt: addMin(110),
      isVegetarianVerified: true,
      allergenInfo: { verified: true, freeFrom: ['peanut', 'seafood', 'egg'], contains: ['soy'], crossContaminationRisk: false },
      status: 'EXPIRING_SOON',
      urgencyScore: 0.65,
      wasteRisk: 'MEDIUM',
      imageUrls: [IMAGES_BY_CAT.COOKED_MEAL[0]]
    },
    // Spec 4.2 Lot B: Bún rau chay 40.000đ x 5 -> total 80.000đ for 2 portions (excluded by "dưới 80k", included by "tối đa 80k")
    {
      id: 'demo-list-veg-b',
      partnerId: 'demo-partner-02',
      title: 'Bún Rau Củ Nấm Rơm Thanh Đạm',
      description: 'Bún tươi nước dùng rau củ ninh ngọt tự nhiên, kèm chả chay.',
      category: 'COOKED_MEAL',
      originalPrice: 70000,
      discountPrice: 40000,
      floorPrice: 28000,
      discountStep: 4000,
      quantity: 5,
      initialQuantity: 6,
      unit: 'phần',
      pickupStartTime: subMin(15),
      pickupEndTime: addMin(75),
      expiryAt: addMin(120),
      isVegetarianVerified: true,
      allergenInfo: { verified: true, freeFrom: ['peanut'], contains: ['soy'], crossContaminationRisk: false },
      status: 'AVAILABLE',
      urgencyScore: 0.55,
      wasteRisk: 'MEDIUM',
      imageUrls: [IMAGES_BY_CAT.COOKED_MEAL[1]]
    },
    // Spec 4.2 Lot C: Gỏi cuốn 35.000đ x 4 -> unverified vegetarian / unknown allergen
    {
      id: 'demo-list-veg-c-unverified',
      partnerId: 'demo-partner-03',
      title: 'Gỏi Cuốn Tươi Rau Thơm (Chưa xác nhận chay)',
      description: 'Cuốn tươi thanh mát, nước chấm đậu phộng tương đen.',
      category: 'COOKED_MEAL',
      originalPrice: 55000,
      discountPrice: 35000,
      floorPrice: 22000,
      discountStep: 3000,
      quantity: 4,
      initialQuantity: 4,
      unit: 'phần',
      pickupStartTime: subMin(10),
      pickupEndTime: addMin(95),
      expiryAt: addMin(130),
      isVegetarianVerified: false,
      allergenInfo: { verified: false, freeFrom: [], contains: ['peanut'], crossContaminationRisk: true },
      status: 'AVAILABLE',
      urgencyScore: 0.6,
      wasteRisk: 'MEDIUM',
      imageUrls: [IMAGES_BY_CAT.COOKED_MEAL[2]]
    },
    // Spec 4.2 Lot D: Cơm đậu 32.000đ x 1 -> only 1 portion left
    {
      id: 'demo-list-veg-d-one',
      partnerId: 'demo-partner-02',
      title: 'Cơm Đậu Hũ Sốt Cà Chua Chay',
      description: 'Suất ăn chay gia đình, còn duy nhất 1 phần cuối.',
      category: 'COOKED_MEAL',
      originalPrice: 55000,
      discountPrice: 32000,
      floorPrice: 22000,
      discountStep: 3000,
      quantity: 1,
      initialQuantity: 4,
      unit: 'phần',
      pickupStartTime: subMin(30),
      pickupEndTime: addMin(60),
      expiryAt: addMin(90),
      isVegetarianVerified: true,
      allergenInfo: { verified: true, freeFrom: ['peanut'], contains: ['soy'], crossContaminationRisk: false },
      status: 'EXPIRING_SOON',
      urgencyScore: 0.78,
      wasteRisk: 'HIGH',
      imageUrls: [IMAGES_BY_CAT.COOKED_MEAL[0]]
    },
    // Spec 1 boundary: pickup closes in 15 mins while partner is ~12 mins away + 5m buffer -> infeasible for buyer at Duy Tan!
    {
      id: 'demo-list-missed-cutoff',
      partnerId: 'demo-partner-11',
      title: 'Hộp Cơm Hải Sản Đặc Biệt (Sát giờ đóng cửa)',
      description: 'Còn rất gần giờ đóng cửa, dùng để kiểm chứng bộ lọc không thể nhận kịp.',
      category: 'COOKED_MEAL',
      originalPrice: 120000,
      discountPrice: 38000,
      floorPrice: 25000,
      discountStep: 5000,
      quantity: 6,
      initialQuantity: 8,
      unit: 'hộp',
      pickupStartTime: subMin(45),
      pickupEndTime: addMin(15),
      expiryAt: addMin(120),
      isVegetarianVerified: false,
      allergenInfo: { verified: true, freeFrom: ['peanut'], contains: ['shellfish'], crossContaminationRisk: false },
      status: 'EXPIRING_SOON',
      urgencyScore: 0.95,
      wasteRisk: 'CRITICAL',
      imageUrls: [IMAGES_BY_CAT.COOKED_MEAL[2]]
    },
    // Low-impression boost candidate (another partner)
    {
      id: 'demo-list-low-impr',
      partnerId: 'demo-partner-04',
      title: 'Set 3 Bánh Tart Trứng & Brioche Bơ',
      description: 'Nướng thơm lừng buổi chiều, cần đẩy bán cuối ca.',
      category: 'BAKERY',
      originalPrice: 85000,
      discountPrice: 36000,
      floorPrice: 25000,
      discountStep: 5000,
      quantity: 9,
      initialQuantity: 10,
      unit: 'set',
      pickupStartTime: subMin(25),
      pickupEndTime: addMin(100),
      expiryAt: addMin(180),
      isVegetarianVerified: true,
      allergenInfo: { verified: true, freeFrom: ['peanut'], contains: ['gluten', 'egg', 'dairy'], crossContaminationRisk: false },
      status: 'EXPIRING_SOON',
      urgencyScore: 0.74,
      wasteRisk: 'HIGH',
      boostedUntil: addMin(100),
      imageUrls: [IMAGES_BY_CAT.BAKERY[1]]
    },
    // Overnight shift listing (22:00 - 00:30 next day)
    {
      id: 'demo-list-overnight',
      partnerId: 'demo-partner-09',
      title: 'Cháo Sườn Sụn Quẩy Giòn Ca Khuya',
      description: 'Phục vụ khung giờ đêm qua nửa đêm tại Hải Châu.',
      category: 'COOKED_MEAL',
      originalPrice: 60000,
      discountPrice: 29000,
      floorPrice: 20000,
      discountStep: 3000,
      quantity: 7,
      initialQuantity: 10,
      unit: 'tô',
      pickupStartTime: subMin(10),
      pickupEndTime: addMin(240),
      expiryAt: addMin(300),
      isVegetarianVerified: false,
      allergenInfo: { verified: true, freeFrom: ['peanut'], contains: ['gluten'], crossContaminationRisk: false },
      status: 'AVAILABLE',
      urgencyScore: 0.45,
      wasteRisk: 'LOW',
      pickupStartStrOverride: '22:00',
      pickupEndStrOverride: '00:30',
      imageUrls: [IMAGES_BY_CAT.COOKED_MEAL[1]]
    },
    // New partner with zero history
    {
      id: 'demo-list-newbie',
      partnerId: 'demo-partner-10',
      title: 'Bánh Mì Hoa Cúc Nguyên Ổ (Quán mới)',
      description: 'Quán mới mở bán trên FoodSaver, bánh mềm thơm bơ sữa.',
      category: 'BAKERY',
      originalPrice: 75000,
      discountPrice: 35000,
      floorPrice: 25000,
      discountStep: 5000,
      quantity: 8,
      initialQuantity: 8,
      unit: 'ổ',
      pickupStartTime: subMin(15),
      pickupEndTime: addMin(110),
      expiryAt: addMin(240),
      isVegetarianVerified: true,
      allergenInfo: { verified: true, freeFrom: ['peanut'], contains: ['gluten', 'dairy', 'egg'], crossContaminationRisk: false },
      status: 'AVAILABLE',
      urgencyScore: 0.52,
      wasteRisk: 'MEDIUM',
      imageUrls: [IMAGES_BY_CAT.BAKERY[2]]
    }
  ];

  // Generate ~51 more diverse listings across partners/categories to reach 60+ active listings in demo
  const extraTitles = {
    BAKERY: ['Bánh Bông Lan Trứng Muối', 'Túi Bánh Su Kem Vani', 'Bánh Mì Ngũ Cốc Hạt Chia', 'Bánh Donut Socola Tươi'],
    COOKED_MEAL: ['Cơm Gà Xé Phay Hội An', 'Mì Quảng Ếch Đồng', 'Bún Thịt Nướng Đà Nẵng', 'Cơm Chay Tam Bảo'],
    DRINKS: ['Trà Đào Cam Sả Ít Đường', 'Nước Ép Dứa Cà Rốt Tươi', 'Sữa Đậu Nành Hạt Sen', 'Trà Sữa Oolong Nhài'],
    FRUITS: ['Hộp Trái Cây Cắt Sẵn 500g', 'Túi Cam Sành & Ổi Lê', 'Combo Dưa Hấu & Xoài Cát'],
    GROCERIES: ['Combo Rau Củ Sạch Hữu Cơ', 'Hộp Sữa Chua & Ngũ Cốc', 'Túi Thực Phẩm Tiện Lợi Cuối Ngày']
  };
  const cats = Object.keys(extraTitles);

  for (let i = 1; i <= 52; i++) {
    const partner = DEMO_PARTNERS[i % DEMO_PARTNERS.length];
    const cat = partner.businessType === 'BAKERY' ? 'BAKERY' : cats[Math.floor(rng() * cats.length)];
    const titles = extraTitles[cat];
    const title = `${titles[i % titles.length]} #${i}`;
    const orig = (45 + Math.floor(rng() * 75)) * 1000;
    const disc = Math.max(18000, Math.round((orig * (0.35 + rng() * 0.25)) / 1000) * 1000);
    const floor = Math.max(12000, Math.round((disc * 0.65) / 1000) * 1000);
    const qty = 2 + Math.floor(rng() * 11);
    const endMins = 35 + Math.floor(rng() * 200);
    const expMins = endMins + 30 + Math.floor(rng() * 120);
    const isVeg = cat === 'FRUITS' || cat === 'DRINKS' || title.toLowerCase().includes('chay') || (cat === 'BAKERY' && rng() > 0.3);

    canonicalListings.push({
      id: `demo-list-gen-${String(i).padStart(3, '0')}`,
      partnerId: partner.partnerId,
      title,
      description: `Suất ăn giải cứu trong ngày từ ${partner.businessName}, đảm bảo vệ sinh ATTP.`,
      category: cat,
      originalPrice: orig,
      discountPrice: disc,
      floorPrice: floor,
      discountStep: 5000,
      quantity: qty,
      initialQuantity: qty + Math.floor(rng() * 4),
      unit: 'phần',
      pickupStartTime: subMin(20),
      pickupEndTime: addMin(endMins),
      expiryAt: addMin(expMins),
      isVegetarianVerified: isVeg,
      allergenInfo: {
        verified: rng() > 0.2,
        freeFrom: rng() > 0.3 ? ['peanut'] : [],
        contains: cat === 'BAKERY' ? ['gluten', 'dairy'] : [],
        crossContaminationRisk: false
      },
      status: endMins <= 90 ? 'EXPIRING_SOON' : 'AVAILABLE',
      urgencyScore: Number((0.3 + rng() * 0.65).toFixed(2)),
      wasteRisk: endMins <= 60 ? 'CRITICAL' : endMins <= 120 ? 'HIGH' : 'MEDIUM',
      imageUrls: [IMAGES_BY_CAT[cat][i % IMAGES_BY_CAT[cat].length]]
    });
  }

  // Ensure main test partner@foodsaver.vn also gets a listing in Đà Nẵng if it exists
  if (existingMainPartner) {
    canonicalListings.push({
      id: 'demo-list-main-partner-12',
      partnerId: existingMainPartner.id,
      title: 'Túi Bánh Sừng Trâu Cuối Ca (Tài khoản Partner Demo)',
      description: 'Bánh tươi cuối ca dành cho màn hình demo Partner Dashboard.',
      category: 'BAKERY',
      originalPrice: 60000,
      discountPrice: 30000,
      floorPrice: 24000,
      discountStep: 5000,
      quantity: 12,
      initialQuantity: 12,
      unit: 'phần',
      pickupStartTime: subMin(15),
      pickupEndTime: addMin(90),
      expiryAt: addMin(150),
      isVegetarianVerified: true,
      allergenInfo: { verified: true, freeFrom: ['peanut'], contains: ['gluten', 'dairy'], crossContaminationRisk: false },
      status: 'EXPIRING_SOON',
      urgencyScore: 0.78,
      wasteRisk: 'HIGH',
      imageUrls: [IMAGES_BY_CAT.BAKERY[0]]
    });
  }

  const partnerById = new Map(DEMO_PARTNERS.map((p) => [p.partnerId, p]));

  for (const item of canonicalListings) {
    const partner = partnerById.get(item.partnerId);
    const lat = partner ? partner.lat : Number(existingMainPartner?.lat || 16.055);
    const lng = partner ? partner.lng : Number(existingMainPartner?.lng || 108.165);
    const pickupAddress = partner ? partner.address : existingMainPartner?.address || 'Đà Nẵng';
    const startStr = item.pickupStartStrOverride || formatHm(item.pickupStartTime);
    const endStr = item.pickupEndStrOverride || formatHm(item.pickupEndTime);

    await prisma.listing.upsert({
      where: { id: item.id },
      update: {
        partnerId: item.partnerId,
        title: item.title,
        description: item.description,
        category: item.category,
        originalPrice: item.originalPrice,
        discountPrice: item.discountPrice,
        floorPrice: item.floorPrice,
        discountStep: item.discountStep,
        quantity: item.quantity,
        initialQuantity: item.initialQuantity,
        unit: item.unit,
        pickupStartTime: item.pickupStartTime,
        pickupEndTime: item.pickupEndTime,
        expiryAt: item.expiryAt,
        pickupAddress,
        lat,
        lng,
        geohash: ngeohash.encode(lat, lng, 7),
        imageUrls: item.imageUrls,
        status: item.status,
        urgencyScore: item.urgencyScore,
        wasteRisk: item.wasteRisk,
        isVegetarianVerified: item.isVegetarianVerified,
        allergenInfo: item.allergenInfo,
        pickupScheduleConfirmed: true,
        hiddenByAdmin: false,
        safetySuspended: false,
        boostedUntil: item.boostedUntil || null,
        metadata: {
          pickupStartTimeStr: startStr,
          pickupEndTimeStr: endStr,
          demoSeed: true
        }
      },
      create: {
        id: item.id,
        partnerId: item.partnerId,
        title: item.title,
        description: item.description,
        category: item.category,
        originalPrice: item.originalPrice,
        discountPrice: item.discountPrice,
        floorPrice: item.floorPrice,
        discountStep: item.discountStep,
        quantity: item.quantity,
        initialQuantity: item.initialQuantity,
        unit: item.unit,
        pickupStartTime: item.pickupStartTime,
        pickupEndTime: item.pickupEndTime,
        expiryAt: item.expiryAt,
        pickupAddress,
        lat,
        lng,
        geohash: ngeohash.encode(lat, lng, 7),
        imageUrls: item.imageUrls,
        safetyNotes: 'Sử dụng trong ngày. Bảo quản nơi khô ráo, thoáng mát.',
        status: item.status,
        urgencyScore: item.urgencyScore,
        wasteRisk: item.wasteRisk,
        isVegetarianVerified: item.isVegetarianVerified,
        allergenInfo: item.allergenInfo,
        pickupScheduleConfirmed: true,
        boostedUntil: item.boostedUntil || null,
        metadata: {
          pickupStartTimeStr: startStr,
          pickupEndTimeStr: endStr,
          demoSeed: true
        }
      }
    });
  }

  // 4. Seed Reference Shift Snapshots (14 days history + Spec 3.1 exact 2, 4, 6 parts/hr shifts for demo-partner-01!)
  const todayIsWeekend = [0, 6].includes(referenceNow.getDay());
  const refRates = [2, 4, 6, 4]; // median = 4 parts/hr -> over 90 min = 6 sold, 6 leftover!
  const refPartners = ['demo-partner-01', ...(existingMainPartner ? [existingMainPartner.id] : [])];

  for (const pid of refPartners) {
    const targetListingId = pid === 'demo-partner-01' ? 'demo-list-bakery-12' : 'demo-list-main-partner-12';
    for (let idx = 0; idx < refRates.length; idx++) {
      const ratePerHr = refRates[idx];
      const daysAgo = 7 * (idx + 1) <= 21 ? 7 * (idx + 1) : 14;
      const shiftStart = new Date(referenceNow.getTime() - daysAgo * 86400000 - 30 * 60000);
      const shiftEnd = new Date(shiftStart.getTime() + 2 * 3600000); // 2 hours open -> rate * 2 sold
      const soldQty = ratePerHr * 2;
      const snapId = `demo-snap-${pid}-${idx + 1}`;
      await prisma.listingShiftSnapshot.upsert({
        where: { id: snapId },
        update: {
          soldQuantity: soldQty,
          handedOverQuantity: soldQty,
          impressionCount: idx === 0 ? 20 : idx === 1 ? 24 : idx === 2 ? 28 : 24,
          clickCount: 6,
          orderCount: Math.max(2, Math.floor(soldQty / 2)),
          completedOrderCount: Math.max(2, Math.floor(soldQty / 2)),
          avgPrice: 30000,
          isWeekend: todayIsWeekend,
          pickupStartAt: shiftStart,
          pickupEndAt: shiftEnd,
          closedAt: shiftEnd
        },
        create: {
          id: snapId,
          listingId: targetListingId,
          partnerId: pid,
          category: 'BAKERY',
          areaKey: 'lien_chieu',
          shiftDate: shiftStart,
          isWeekend: todayIsWeekend,
          initialQuantity: 12,
          addedQuantity: 0,
          reservedQuantity: 0,
          releasedQuantity: 0,
          soldQuantity: soldQty,
          handedOverQuantity: soldQty,
          revokedQuantity: 0,
          remainingQuantity: Math.max(0, 12 - soldQty),
          impressionCount: idx === 0 ? 20 : idx === 1 ? 24 : idx === 2 ? 28 : 24,
          clickCount: 6,
          orderCount: Math.max(2, Math.floor(soldQty / 2)),
          completedOrderCount: Math.max(2, Math.floor(soldQty / 2)),
          avgPrice: 30000,
          pickupStartAt: shiftStart,
          pickupEndAt: shiftEnd,
          capturedAt: shiftStart,
          closedAt: shiftEnd
        }
      });
    }
  }

  // Regional reference snapshots for BAKERY / COOKED_MEAL / DRINKS / FRUITS / GROCERIES
  for (let i = 0; i < 16; i++) {
    const partner = DEMO_PARTNERS[i % 8];
    const cat = partner.businessType === 'BAKERY' ? 'BAKERY' : 'COOKED_MEAL';
    const listingId = cat === 'BAKERY' ? 'demo-list-low-impr' : 'demo-list-veg-a';
    const shiftStart = new Date(referenceNow.getTime() - (i + 1) * 86400000);
    const shiftEnd = new Date(shiftStart.getTime() + 2 * 3600000);
    const sold = 2 + (i % 5);
    const snapId = `demo-snap-reg-${i + 1}`;
    await prisma.listingShiftSnapshot.upsert({
      where: { id: snapId },
      update: {
        isWeekend: todayIsWeekend,
        soldQuantity: sold,
        handedOverQuantity: sold
      },
      create: {
        id: snapId,
        listingId,
        partnerId: partner.partnerId,
        category: cat,
        areaKey: partner.areaKey,
        shiftDate: shiftStart,
        isWeekend: todayIsWeekend,
        initialQuantity: 10,
        soldQuantity: sold,
        handedOverQuantity: sold,
        remainingQuantity: 10 - sold,
        impressionCount: 24 + (i % 10),
        clickCount: 5 + (i % 4),
        orderCount: 3,
        completedOrderCount: 3,
        avgPrice: 35000,
        pickupStartAt: shiftStart,
        pickupEndAt: shiftEnd,
        capturedAt: shiftStart,
        closedAt: shiftEnd
      }
    });
  }

  // 5. Seed Historical Orders + Ledger Transactions + Discovery Events + Attributions (14 days)
  const platformRevAcc = await prisma.ledgerAccount.findUnique({ where: { code: 'platform_revenue' } });
  const buyersList = ['demo-buyer-01', 'demo-buyer-02', 'demo-buyer-03'];

  for (let i = 1; i <= 24; i++) {
    const orderId = `demo-hist-order-${String(i).padStart(3, '0')}`;
    const orderNumber = `FSDEMO${String(i).padStart(4, '0')}`;
    const buyerId = i <= 12 ? 'demo-buyer-01' : i <= 20 ? 'demo-buyer-02' : 'demo-buyer-03';
    const listingId = i % 3 === 0 ? 'demo-list-veg-a' : i % 2 === 0 ? 'demo-list-bakery-12' : 'demo-list-low-impr';
    const unitPrice = listingId === 'demo-list-veg-a' ? 39000 : listingId === 'demo-list-bakery-12' ? 30000 : 36000;
    const qty = (i % 2) + 1;
    const merchTotal = unitPrice * qty;
    const serviceFee = Math.round(merchTotal * 0.1);
    const createdAt = new Date(referenceNow.getTime() - ((i % 14) + 1) * 86400000);
    const isCompleted = i <= 18;
    const isCancelled = i >= 19 && i <= 22;
    const status = isCompleted ? 'COMPLETED' : isCancelled ? 'CANCELLED' : 'EXPIRED';
    const surface = i % 4 === 0 ? 'CHAT' : i % 3 === 0 ? 'SEARCH' : i % 5 === 0 ? 'DIRECT' : 'HOME';
    const variant = i % 2 === 0 ? 'C_FULL' : 'B_TIME_DIST';
    const reqId = surface === 'DIRECT' ? null : `demo-req-${String(i).padStart(3, '0')}`;

    await prisma.order.upsert({
      where: { id: orderId },
      update: { status },
      create: {
        id: orderId,
        orderNumber,
        listingId,
        customerId: buyerId,
        quantity: qty,
        unitPrice,
        merchandiseTotal: merchTotal,
        serviceFee,
        serviceFeePercentage: 10,
        totalPrice: merchTotal,
        status,
        paymentStatus: isCompleted ? 'PAID' : 'PENDING',
        reservationStatus: isCompleted ? 'CONFIRMED' : 'RELEASED',
        fulfillmentType: 'PICKUP',
        paymentMethod: 'COD',
        pickupTimeWindow: '18:00 - 20:00',
        pickupStartAt: createdAt,
        pickupEndAt: new Date(createdAt.getTime() + 2 * 3600000),
        completedAt: isCompleted ? new Date(createdAt.getTime() + 3600000) : null,
        sourceRequestId: reqId,
        sourceSurface: surface,
        createdAt
      }
    });

    if (reqId) {
      await prisma.discoveryRequest.upsert({
        where: { requestId: reqId },
        update: {},
        create: {
          requestId: reqId,
          sessionKey: `demo-sess-${buyerId}`,
          userId: buyerId,
          surface,
          variant,
          rankingVersion: 'v1.0.0',
          sortBy: variant === 'C_FULL' ? 'FOR_YOU' : 'NEAREST',
          areaKey: 'lien_chieu',
          lat: 16.052,
          lng: 108.1615,
          radiusKm: 4,
          quantityRequested: qty,
          resultCount: 12,
          latencyMs: 35 + (i % 25),
          createdAt
        }
      });

      const imprId = `demo-evt-impr-${i}`;
      await prisma.discoveryEvent.upsert({
        where: { id: imprId },
        update: {},
        create: {
          id: imprId,
          requestId: reqId,
          sessionKey: `demo-sess-${buyerId}`,
          userId: buyerId,
          listingId,
          rank: (i % 5) + 1,
          variant,
          rankingVersion: 'v1.0.0',
          surface,
          eventType: 'IMPRESSION',
          visibleMs: 1500,
          eventAt: createdAt
        }
      });

      const clickId = `demo-evt-click-${i}`;
      await prisma.discoveryEvent.upsert({
        where: { id: clickId },
        update: {},
        create: {
          id: clickId,
          requestId: reqId,
          sessionKey: `demo-sess-${buyerId}`,
          userId: buyerId,
          listingId,
          rank: (i % 5) + 1,
          variant,
          rankingVersion: 'v1.0.0',
          surface,
          eventType: 'CLICK',
          eventAt: new Date(createdAt.getTime() + 4000)
        }
      });

      await prisma.orderAttribution.upsert({
        where: { orderId },
        update: {},
        create: {
          orderId,
          userId: buyerId,
          sessionKey: `demo-sess-${buyerId}`,
          listingId,
          requestId: reqId,
          clickEventId: clickId,
          surface,
          variant,
          rankingVersion: 'v1.0.0',
          isDirect: false,
          attributedAt: createdAt
        }
      });
    } else {
      await prisma.orderAttribution.upsert({
        where: { orderId },
        update: {},
        create: {
          orderId,
          userId: buyerId,
          listingId,
          surface: 'DIRECT',
          isDirect: true,
          attributedAt: createdAt
        }
      });
    }

    // Ledger Credit Entry for completed orders so Net Platform Fee matches Ledger!
    if (isCompleted && platformRevAcc) {
      const ltxId = `demo-ltx-${orderId}`;
      const existingLtx = await prisma.ledgerTransaction.findUnique({ where: { id: ltxId } });
      if (!existingLtx) {
        const partnerAccCode = `partner_receivable:demo-partner`;
        let partnerAcc = await prisma.ledgerAccount.findUnique({ where: { code: partnerAccCode } });
        if (!partnerAcc) {
          partnerAcc = await prisma.ledgerAccount.create({
            data: {
              code: partnerAccCode,
              type: 'PARTNER_RECEIVABLE',
              name: 'Phải thu phí đối tác Demo',
              currency: 'VND',
              balance: 0
            }
          });
        }
        await prisma.ledgerTransaction.create({
          data: {
            id: ltxId,
            transactionNo: `LTX_DEMO_${String(i).padStart(4, '0')}`,
            idempotencyKey: `demo_fee_${orderId}`,
            orderId,
            type: 'CASH_COMMISSION_BOOKING',
            amount: serviceFee,
            description: `Phí nền tảng đơn demo ${orderNumber}`,
            createdAt,
            entries: {
              create: [
                { accountId: partnerAcc.id, entryType: 'DEBIT', amount: serviceFee, createdAt },
                { accountId: platformRevAcc.id, entryType: 'CREDIT', amount: serviceFee, createdAt }
              ]
            }
          }
        });
      }
    }
  }

  // Extra impression events across A/B/C cohorts so discovery analytics charts have realistic sample sizes
  for (let k = 1; k <= 60; k++) {
    const reqId = `demo-cohort-req-${String(Math.ceil(k / 3)).padStart(3, '0')}`;
    const variant = k <= 20 ? 'A_EXPIRY' : k <= 40 ? 'B_TIME_DIST' : 'C_FULL';
    const surface = k % 3 === 0 ? 'SEARCH' : 'HOME';
    const buyerId = buyersList[k % buyersList.length];
    const listingId = canonicalListings[k % 9].id;
    const createdAt = new Date(referenceNow.getTime() - ((k % 7) + 1) * 3600000);

    await prisma.discoveryRequest.upsert({
      where: { requestId: reqId },
      update: {},
      create: {
        requestId: reqId,
        sessionKey: `demo-sess-${buyerId}`,
        userId: buyerId,
        surface,
        variant,
        rankingVersion: 'v1.0.0',
        sortBy: variant === 'C_FULL' ? 'FOR_YOU' : variant === 'B_TIME_DIST' ? 'NEAREST' : 'EXPIRY',
        areaKey: 'lien_chieu',
        lat: 16.052,
        lng: 108.1615,
        radiusKm: 5,
        quantityRequested: 1,
        resultCount: 10,
        latencyMs: 28 + (k % 20),
        createdAt
      }
    });

    await prisma.discoveryEvent.upsert({
      where: { id: `demo-cohort-impr-${k}` },
      update: {},
      create: {
        id: `demo-cohort-impr-${k}`,
        requestId: reqId,
        sessionKey: `demo-sess-${buyerId}`,
        userId: buyerId,
        listingId,
        rank: (k % 10) + 1,
        variant,
        rankingVersion: 'v1.0.0',
        surface,
        eventType: 'IMPRESSION',
        visibleMs: 1400,
        eventAt: createdAt
      }
    });
  }

  // Add Favorites for buyer 1 & buyer 2
  await prisma.favorite.upsert({
    where: { userId_listingId: { userId: 'demo-buyer-01', listingId: 'demo-list-bakery-12' } },
    update: {},
    create: { userId: 'demo-buyer-01', listingId: 'demo-list-bakery-12' }
  });
  await prisma.favorite.upsert({
    where: { userId_listingId: { userId: 'demo-buyer-02', listingId: 'demo-list-veg-a' } },
    update: {},
    create: { userId: 'demo-buyer-02', listingId: 'demo-list-veg-a' }
  });

  // Also add impressions on demo-list-bakery-12 (low impressions: 8 vs median 24) and demo-list-low-impr (22 impressions, 0 orders -> high impressions, low conversion)
  const evalReqId = 'demo-req-live-eval';
  await prisma.discoveryRequest.upsert({
    where: { requestId: evalReqId },
    update: {},
    create: {
      requestId: evalReqId,
      sessionKey: 'demo-sess-eval',
      surface: 'SEARCH',
      variant: 'C_FULL',
      rankingVersion: 'v1.0.0',
      sortBy: 'FOR_YOU',
      areaKey: 'lien_chieu',
      resultCount: 10,
      latencyMs: 32,
      createdAt: subMin(30)
    }
  });
  for (let idx = 1; idx <= 8; idx++) {
    await prisma.discoveryEvent.upsert({
      where: { id: `demo-live-impr-bakery-${idx}` },
      update: {},
      create: {
        id: `demo-live-impr-bakery-${idx}`,
        requestId: evalReqId,
        sessionKey: `demo-sess-live-${idx}`,
        listingId: 'demo-list-bakery-12',
        rank: 6,
        variant: 'C_FULL',
        surface: 'SEARCH',
        eventType: 'IMPRESSION',
        visibleMs: 1500,
        eventAt: subMin(20 - idx)
      }
    });
  }
  for (let idx = 1; idx <= 22; idx++) {
    await prisma.discoveryEvent.upsert({
      where: { id: `demo-live-impr-tart-${idx}` },
      update: {},
      create: {
        id: `demo-live-impr-tart-${idx}`,
        requestId: evalReqId,
        sessionKey: `demo-sess-tart-${idx}`,
        listingId: 'demo-list-low-impr',
        rank: 3,
        variant: 'C_FULL',
        surface: 'SEARCH',
        eventType: 'IMPRESSION',
        visibleMs: 1800,
        eventAt: subMin(25 - (idx % 20))
      }
    });
  }

  return {
    partners: DEMO_PARTNERS.length,
    buyers: DEMO_BUYERS.length,
    listings: canonicalListings.length,
    referenceNow: referenceNow.toISOString()
  };
}

if (process.argv[1] && process.argv[1].endsWith('seed_demo.js')) {
  seedDemoDataset()
    .then((summary) => {
      console.log('✅ [Demo Seed] Deterministic demo dataset ready:', summary);
    })
    .catch((err) => {
      console.error('❌ [Demo Seed] Error:', err);
      process.exit(1);
    })
    .finally(() => prisma.$disconnect());
}
