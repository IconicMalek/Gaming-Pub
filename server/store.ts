import { and, asc, count, desc, eq, gte, like, lte, or, sql, sum } from "drizzle-orm";
import { nanoid } from "nanoid";
import {
  cartItems,
  categories,
  favorites,
  inventory,
  notifications,
  orderItems,
  orderStatusHistory,
  orders,
  products,
  requestStatusHistory,
  requests,
  storeSettings,
  users,
  type OrderStatus,
  type ProductCategory,
  type RequestStatus,
} from "../drizzle/schema";
import { CATALOG_GAME_TITLES, slugify } from "../shared/catalog";
import { getDb } from "./db";
import { storagePut } from "./storage";

function requireDb() {
  return getDb().then((db) => {
    if (!db) throw new Error("Database is not configured");
    return db;
  });
}

function money(value: string | number | null | undefined) {
  return value === null || value === undefined ? null : Number(value);
}

export function sanitizeRichText(value: string) {
  return value
    .replace(/<\/?script[^>]*>/gi, "")
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/javascript\s*:/gi, "")
    .replace(/<(?!\/?(p|br|strong|b|em|i|u|ul|ol|li|a)(\s|>))[^>]*>/gi, "")
    .trim();
}

let seedPromise: Promise<void> | null = null;

export async function ensureCatalogSeed() {
  const db = await requireDb();
  const categoryRows = [
    ["Games", "games"],
    ["Movies", "movies"],
    ["Series", "series"],
    ["Hardware", "hardware"],
    ["Other", "other"],
  ] as const;
  if (seedPromise) return seedPromise;
  const existing = await db.select({ id: products.id }).from(products).where(eq(products.slug, "half-life-2")).limit(1);
  if (existing[0]) return;
  seedPromise = (async () => {
    for (const [name, slug] of categoryRows) {
      await db.insert(categories).values({ name, slug }).onDuplicateKeyUpdate({ set: { name: sql`name` } });
    }
    for (const name of CATALOG_GAME_TITLES) {
      await db.insert(products).values({
        name,
        slug: slugify(name),
        category: "GAME",
        availability: false,
        price: null,
        stock: null,
        unlimitedInventory: false,
      }).onDuplicateKeyUpdate({ set: { name: sql`name` } });
    }
  })();
  try {
    await seedPromise;
  } finally {
    seedPromise = null;
  }
}

export type CatalogInput = {
  category?: ProductCategory;
  search?: string;
  genre?: string;
  platform?: string;
  availableOnly?: boolean;
  sort?: "popular" | "menu" | "newest" | "price-low" | "price-high" | "name-asc" | "name-desc";
  limit?: number;
  offset?: number;
};

export async function listProducts(input: CatalogInput = {}) {
  await ensureCatalogSeed();
  const db = await requireDb();
  const predicates = [];
  if (input.category) predicates.push(eq(products.category, input.category));
  if (input.search?.trim()) {
    const q = `%${input.search.trim()}%`;
    predicates.push(or(like(products.name, q), like(products.genre, q), like(products.platform, q)));
  }
  if (input.genre) predicates.push(like(products.genre, `%${input.genre}%`));
  if (input.platform) predicates.push(like(products.platform, `%${input.platform}%`));
  if (input.availableOnly) predicates.push(eq(products.availability, true));

  const orderBy = input.sort === "price-low" ? [asc(products.price)]
    : input.sort === "price-high" ? [desc(products.price)]
    : input.sort === "name-asc" ? [asc(products.name)]
    : input.sort === "name-desc" ? [desc(products.name)]
    : input.sort === "newest" ? [desc(products.createdAt)]
    : input.category === "GAME" ? [desc(products.featured), asc(products.menuOrder), desc(products.createdAt)]
    : [desc(products.createdAt)];

  return db.select().from(products)
    .where(predicates.length ? and(...predicates) : undefined)
    .orderBy(...orderBy)
    .limit(Math.min(input.limit ?? 24, 60))
    .offset(Math.max(input.offset ?? 0, 0));
}

export async function getProductBySlug(slug: string) {
  await ensureCatalogSeed();
  const db = await requireDb();
  const rows = await db.select().from(products).where(eq(products.slug, slug)).limit(1);
  return rows[0] ?? null;
}

export async function getProductById(id: number) {
  const db = await requireDb();
  const rows = await db.select().from(products).where(eq(products.id, id)).limit(1);
  return rows[0] ?? null;
}

export async function getFavoriteIds(userId: number) {
  const db = await requireDb();
  const rows = await db.select({ productId: favorites.productId }).from(favorites).where(eq(favorites.userId, userId));
  return rows.map((row) => row.productId);
}

export async function toggleFavorite(userId: number, productId: number) {
  const db = await requireDb();
  const existing = await db.select().from(favorites).where(and(eq(favorites.userId, userId), eq(favorites.productId, productId))).limit(1);
  if (existing[0]) {
    await db.delete(favorites).where(eq(favorites.id, existing[0].id));
    return { favorited: false };
  }
  await db.insert(favorites).values({ userId, productId });
  return { favorited: true };
}

export async function listFavorites(userId: number) {
  const db = await requireDb();
  return db.select({ favorite: favorites, product: products })
    .from(favorites)
    .innerJoin(products, eq(favorites.productId, products.id))
    .where(eq(favorites.userId, userId))
    .orderBy(desc(favorites.createdAt));
}

async function getCartRows(userId: number) {
  const db = await requireDb();
  return db.select({ item: cartItems, product: products })
    .from(cartItems)
    .innerJoin(products, eq(cartItems.productId, products.id))
    .where(eq(cartItems.userId, userId))
    .orderBy(desc(cartItems.updatedAt));
}

export async function getCart(userId: number) {
  const rows = await getCartRows(userId);
  const items = rows.map(({ item, product }) => ({
    ...item,
    product,
    unitPrice: money(product.price),
    lineTotal: money(product.price) === null ? null : money(product.price)! * item.quantity,
    purchasable: Boolean(product.availability && product.price !== null && (product.unlimitedInventory || (product.stock ?? 0) >= item.quantity)),
  }));
  const subtotal = items.reduce((total, item) => total + (item.lineTotal ?? 0), 0);
  return { items, subtotal, total: subtotal, hasUnavailableItems: items.some((item) => !item.purchasable) };
}

async function validatePurchasable(productId: number, quantity: number) {
  const product = await getProductById(productId);
  if (!product) throw new Error("Product not found");
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) throw new Error("Quantity must be between 1 and 99");
  if (!product.availability || product.price === null) throw new Error("This product is not currently available");
  if (!product.unlimitedInventory && (product.stock ?? 0) < quantity) throw new Error("Requested quantity is not in stock");
  return product;
}

export async function addToCart(userId: number, productId: number, quantity: number) {
  await validatePurchasable(productId, quantity);
  const db = await requireDb();
  const existing = await db.select().from(cartItems).where(and(eq(cartItems.userId, userId), eq(cartItems.productId, productId))).limit(1);
  if (existing[0]) {
    const nextQuantity = existing[0].quantity + quantity;
    await validatePurchasable(productId, nextQuantity);
    await db.update(cartItems).set({ quantity: nextQuantity }).where(eq(cartItems.id, existing[0].id));
  } else {
    await db.insert(cartItems).values({ userId, productId, quantity });
  }
  return getCart(userId);
}

export async function updateCartItem(userId: number, itemId: number, quantity: number) {
  const db = await requireDb();
  const rows = await db.select().from(cartItems).where(and(eq(cartItems.id, itemId), eq(cartItems.userId, userId))).limit(1);
  if (!rows[0]) throw new Error("Cart item not found");
  if (quantity === 0) {
    await db.delete(cartItems).where(eq(cartItems.id, itemId));
  } else {
    await validatePurchasable(rows[0].productId, quantity);
    await db.update(cartItems).set({ quantity }).where(eq(cartItems.id, itemId));
  }
  return getCart(userId);
}

export async function removeCartItem(userId: number, itemId: number) {
  const db = await requireDb();
  await db.delete(cartItems).where(and(eq(cartItems.id, itemId), eq(cartItems.userId, userId)));
  return getCart(userId);
}

export async function listStorageOptions() {
  const db = await requireDb();
  return db.select({ product: products, stock: inventory })
    .from(products)
    .innerJoin(inventory, eq(products.id, inventory.productId))
    .where(and(eq(products.category, "HARDWARE"), eq(products.availability, true), sql`${inventory.stock} - ${inventory.reserved} > 0`));
}

export function normalizeCustomerPhone(value: string) {
  const trimmed = value.trim();
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15) throw new Error("Phone number must contain between 8 and 15 digits");
  return trimmed;
}

export async function createOrder(userId: number, storageRequirement: string, customerPhone: string) {
  const db = await requireDb();
  const cart = await getCart(userId);
  if (!cart.items.length) throw new Error("Your cart is empty");
  if (cart.hasUnavailableItems) throw new Error("One or more cart items are unavailable or out of stock");
  if (!storageRequirement) throw new Error("Choose a storage option or confirm you have your own hard drive");
  const normalizedCustomerPhone = normalizeCustomerPhone(customerPhone);
  let storageProduct: NonNullable<Awaited<ReturnType<typeof getProductById>>> | null = null;
  if (storageRequirement !== "OWN_HDD") {
    const storageProductId = Number(storageRequirement.replace("PRODUCT_", ""));
    if (!Number.isInteger(storageProductId)) throw new Error("Invalid storage selection");
    const options = await listStorageOptions();
    storageProduct = options.find(({ product }) => product.id === storageProductId)?.product ?? null;
    if (!storageProduct || storageProduct.price === null) throw new Error("Selected storage is no longer available");
  }
  const orderTotal = cart.total + (storageProduct?.price ? Number(storageProduct.price) : 0);

  return db.transaction(async (tx) => {
    const [created] = await tx.insert(orders).values({
      userId,
      status: "PENDING_ACCEPTANCE",
      subtotal: orderTotal.toFixed(2),
      total: orderTotal.toFixed(2),
      storageRequirement,
      customerPhone: normalizedCustomerPhone,
    });
    const orderId = Number(created.insertId);
    for (const item of cart.items) {
      await tx.insert(orderItems).values({
        orderId,
        productId: item.product.id,
        quantity: item.quantity,
        unitPrice: Number(item.product.price).toFixed(2),
        subtotal: Number(item.lineTotal).toFixed(2),
        productName: item.product.name,
      });
      if (!item.product.unlimitedInventory && item.product.category === "HARDWARE") {
        await tx.update(inventory).set({ reserved: sql`${inventory.reserved} + ${item.quantity}` }).where(eq(inventory.productId, item.product.id));
      }
    }
    if (storageProduct) {
      await tx.insert(orderItems).values({
        orderId,
        productId: storageProduct.id,
        quantity: 1,
        unitPrice: Number(storageProduct.price).toFixed(2),
        subtotal: Number(storageProduct.price).toFixed(2),
        productName: storageProduct.name,
      });
      await tx.update(inventory).set({ reserved: sql`${inventory.reserved} + 1` }).where(eq(inventory.productId, storageProduct.id));
    }
    await tx.insert(orderStatusHistory).values({ orderId, status: "PENDING_ACCEPTANCE", note: "Order submitted for review", changedBy: userId });
    await tx.delete(cartItems).where(eq(cartItems.userId, userId));
    return getOrder(userId, orderId);
  });
}

export async function getMyOrders(userId: number) {
  const db = await requireDb();
  return db.select().from(orders).where(eq(orders.userId, userId)).orderBy(desc(orders.createdAt));
}

export async function listAllOrders() {
  const db = await requireDb();
  return db.select({ order: orders, customerName: users.name, customerEmail: users.email }).from(orders).leftJoin(users, eq(orders.userId, users.id)).orderBy(desc(orders.createdAt));
}

export async function getOrder(userId: number, orderId: number, admin = false) {
  const db = await requireDb();
  const orderRows = await db.select().from(orders).where(and(eq(orders.id, orderId), admin ? undefined : eq(orders.userId, userId))).limit(1);
  const order = orderRows[0];
  if (!order) return null;
  const [items, history, customerRows] = await Promise.all([
    db.select().from(orderItems).where(eq(orderItems.orderId, orderId)).orderBy(asc(orderItems.id)),
    db.select().from(orderStatusHistory).where(eq(orderStatusHistory.orderId, orderId)).orderBy(asc(orderStatusHistory.createdAt)),
    admin ? db.select({ id: users.id, name: users.name, email: users.email, phone: users.phone, loginMethod: users.loginMethod, createdAt: users.createdAt }).from(users).where(eq(users.id, order.userId)).limit(1) : Promise.resolve([]),
  ]);
  return { order, items, history, customer: admin ? customerRows[0] ?? null : undefined };
}

const ORDER_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PENDING_ACCEPTANCE: ["ACCEPTED", "REJECTED", "CANCELLED"],
  ACCEPTED: ["PREPARING", "CANCELLED"],
  PREPARING: ["READY", "CANCELLED"],
  READY: ["COMPLETED", "CANCELLED"],
  COMPLETED: [],
  REJECTED: [],
  CANCELLED: [],
};

export function isValidOrderTransition(from: OrderStatus, to: OrderStatus) {
  return ORDER_TRANSITIONS[from].includes(to);
}

export async function changeOrderStatus(orderId: number, status: OrderStatus, actorId: number, note?: string) {
  const db = await requireDb();
  const rows = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
  const order = rows[0];
  if (!order) throw new Error("Order not found");
  if (!ORDER_TRANSITIONS[order.status].includes(status)) throw new Error(`Invalid transition from ${order.status} to ${status}`);
  await db.transaction(async (tx) => {
    await tx.update(orders).set({ status }).where(eq(orders.id, orderId));
    await tx.insert(orderStatusHistory).values({ orderId, status, changedBy: actorId, note: note ?? null });
    await tx.insert(notifications).values({ userId: order.userId, title: `Order ${status.toLowerCase().replaceAll("_", " ")}`, body: note ?? `Order #${orderId} is now ${status.toLowerCase().replaceAll("_", " ")}.`, kind: "ORDER_STATUS" });
    if (status === "COMPLETED" || status === "CANCELLED" || status === "REJECTED") {
      const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, orderId));
      for (const item of items) {
        const product = await getProductById(item.productId);
        if (product?.category === "HARDWARE" && !product.unlimitedInventory) {
          await tx.update(inventory).set({ reserved: sql`GREATEST(${inventory.reserved} - ${item.quantity}, 0)`, stock: status === "COMPLETED" ? sql`GREATEST(${inventory.stock} - ${item.quantity}, 0)` : sql`${inventory.stock}` }).where(eq(inventory.productId, item.productId));
        }
      }
    }
  });
  return getOrder(order.userId, orderId, true);
}

export function validateImdb(imdbId?: string, imdbUrl?: string) {
  if (imdbId && !/^tt\d{7,10}$/.test(imdbId)) throw new Error("IMDb ID must look like tt1234567");
  if (imdbUrl && !/^https?:\/\/(www\.)?imdb\.com\/(title|name)\/tt\d{7,10}\/?(?:\?.*)?$/.test(imdbUrl)) throw new Error("IMDb URL is not valid");
  if (imdbId && imdbUrl && !imdbUrl.includes(imdbId)) throw new Error("IMDb ID and URL do not match");
}

export async function createRequest(userId: number, input: {
  type: "GAME" | "MOVIE" | "SERIES";
  title: string;
  imdbId?: string;
  imdbUrl?: string;
  platform?: string;
  releaseYear?: number;
  quality?: string;
  requestScope?: string;
  seasons?: string;
  notes?: string;
}) {
  validateImdb(input.imdbId, input.imdbUrl);
  const db = await requireDb();
  const code = `REQ-${input.type}-${nanoid(8).toUpperCase()}`;
  const [created] = await db.insert(requests).values({ ...input, requestCode: code, userId, status: "PENDING" });
  const requestId = Number(created.insertId);
  await db.insert(requestStatusHistory).values({ requestId, status: "PENDING", changedBy: userId, note: "Request submitted" });
  return getRequest(userId, requestId);
}

export async function listMyRequests(userId: number) {
  const db = await requireDb();
  return db.select().from(requests).where(eq(requests.userId, userId)).orderBy(desc(requests.createdAt));
}

export async function getRequest(userId: number, requestId: number, admin = false) {
  const db = await requireDb();
  const rows = await db.select().from(requests).where(and(eq(requests.id, requestId), admin ? undefined : eq(requests.userId, userId))).limit(1);
  const request = rows[0];
  if (!request) return null;
  const history = await db.select().from(requestStatusHistory).where(eq(requestStatusHistory.requestId, requestId)).orderBy(asc(requestStatusHistory.createdAt));
  return { request, history };
}

const REQUEST_TRANSITIONS: Record<RequestStatus, RequestStatus[]> = {
  PENDING: ["REVIEWING", "REJECTED", "CANCELLED"],
  REVIEWING: ["AVAILABLE", "REJECTED", "CANCELLED"],
  AVAILABLE: ["COMPLETED", "REJECTED"],
  COMPLETED: [],
  REJECTED: [],
  CANCELLED: [],
};

export function isValidRequestTransition(from: RequestStatus, to: RequestStatus) {
  return REQUEST_TRANSITIONS[from].includes(to);
}

export async function listAdminRequests() {
  const db = await requireDb();
  return db.select().from(requests).orderBy(desc(requests.createdAt));
}

export async function changeRequestStatus(requestId: number, status: RequestStatus, actorId: number, adminNotes?: string) {
  const db = await requireDb();
  const rows = await db.select().from(requests).where(eq(requests.id, requestId)).limit(1);
  const request = rows[0];
  if (!request) throw new Error("Request not found");
  if (!REQUEST_TRANSITIONS[request.status].includes(status)) throw new Error(`Invalid request transition from ${request.status} to ${status}`);
  await db.transaction(async (tx) => {
    await tx.update(requests).set({ status, adminNotes: adminNotes ?? request.adminNotes }).where(eq(requests.id, requestId));
    await tx.insert(requestStatusHistory).values({ requestId, status, changedBy: actorId, note: adminNotes ?? null });
    await tx.insert(notifications).values({ userId: request.userId, title: `Request ${status.toLowerCase()}`, body: adminNotes ?? `Your request for ${request.title} is now ${status.toLowerCase()}.`, kind: "REQUEST_STATUS" });
  });
  return getRequest(request.userId, requestId, true);
}

export async function listNotifications(userId: number) {
  const db = await requireDb();
  return db.select().from(notifications).where(eq(notifications.userId, userId)).orderBy(desc(notifications.createdAt));
}

export async function getAdminOverview() {
  const db = await requireDb();
  const [[orderStats], [customerStats], [productStats], [requestStats], revenueRows] = await Promise.all([
    db.select({ total: count(), pending: sql<number>`SUM(CASE WHEN ${orders.status} = 'PENDING_ACCEPTANCE' THEN 1 ELSE 0 END)`, completed: sql<number>`SUM(CASE WHEN ${orders.status} = 'COMPLETED' THEN 1 ELSE 0 END)` }).from(orders),
    db.select({ total: count() }).from(users),
    db.select({ total: count() }).from(products),
    db.select({ total: count(), pending: sql<number>`SUM(CASE WHEN ${requests.status} = 'PENDING' THEN 1 ELSE 0 END)`, completed: sql<number>`SUM(CASE WHEN ${requests.status} = 'COMPLETED' THEN 1 ELSE 0 END)` }).from(requests),
    db.select({ revenue: sum(orders.total) }).from(orders).where(eq(orders.status, "COMPLETED")),
  ]);
  return { orderStats, customerStats, productStats, requestStats, revenue: money(revenueRows[0]?.revenue) ?? 0 };
}

export async function listAdminProducts() {
  const db = await requireDb();
  return db.select().from(products).orderBy(desc(products.updatedAt));
}

export async function getWhatsAppBusinessNumber() {
  const db = await requireDb();
  const rows = await db.select({ settingValue: storeSettings.settingValue }).from(storeSettings).where(eq(storeSettings.settingKey, "whatsapp_business_number")).limit(1);
  return rows[0]?.settingValue ?? process.env.WHATSAPP_BUSINESS_NUMBER ?? "";
}

export const DEFAULT_WHATSAPP_TEMPLATES = {
  en: "Hello, I would like to discuss my order.\n\nCustomer: {{customerName}}\nOrder ID: {{orderId}}\n\nProducts:\n{{items}}\n\nTotal: {{total}} EGP\n{{storage}}\n\nThis message is for communication only; it does not confirm payment.",
  ar: "مرحباً، أود مناقشة طلبي.\n\nالعميل: {{customerName}}\nرقم الطلب: {{orderId}}\n\nالمنتجات:\n{{items}}\n\nالإجمالي: {{total}} جنيه مصري\n{{storage}}\n\nهذه الرسالة للتواصل فقط ولا تؤكد الدفع.",
} as const;

const WHATSAPP_TEMPLATE_KEYS = ["{{customerName}}", "{{orderId}}", "{{items}}", "{{total}}", "{{storage}}"] as const;

export function validateWhatsAppTemplate(template: string) {
  if (template.trim().length < 20 || template.length > 10000) throw new Error("WhatsApp template must be between 20 and 10,000 characters");
  const missing = WHATSAPP_TEMPLATE_KEYS.filter((key) => !template.includes(key));
  if (missing.length) throw new Error(`WhatsApp template is missing: ${missing.join(", ")}`);
  return template.trim();
}

export async function getWhatsAppTemplate(language: "en" | "ar") {
  const db = await requireDb();
  const key = language === "ar" ? "whatsapp_template_ar" : "whatsapp_template_en";
  const rows = await db.select({ settingValue: storeSettings.settingValue }).from(storeSettings).where(eq(storeSettings.settingKey, key)).limit(1);
  return rows[0]?.settingValue || DEFAULT_WHATSAPP_TEMPLATES[language];
}

export async function getAdminSettings() {
  const [whatsappBusinessNumber, englishTemplate, arabicTemplate] = await Promise.all([getWhatsAppBusinessNumber(), getWhatsAppTemplate("en"), getWhatsAppTemplate("ar")]);
  return { whatsappBusinessNumber, englishTemplate, arabicTemplate };
}

export function hasValidWhatsAppBusinessNumber(value: string) {
  return !value.trim() || value.replace(/\D/g, "").length >= 8;
}

export async function updateAdminSettings(actorId: number, input: { whatsappBusinessNumber: string; englishTemplate?: string; arabicTemplate?: string }) {
  const whatsappBusinessNumber = input.whatsappBusinessNumber.trim();
  if (!hasValidWhatsAppBusinessNumber(whatsappBusinessNumber)) throw new Error("WhatsApp number must contain at least 8 digits");
  const englishTemplate = validateWhatsAppTemplate(input.englishTemplate ?? DEFAULT_WHATSAPP_TEMPLATES.en);
  const arabicTemplate = validateWhatsAppTemplate(input.arabicTemplate ?? DEFAULT_WHATSAPP_TEMPLATES.ar);
  const db = await requireDb();
  for (const [settingKey, settingValue] of [["whatsapp_business_number", whatsappBusinessNumber || null], ["whatsapp_template_en", englishTemplate], ["whatsapp_template_ar", arabicTemplate]] as const) {
    await db.insert(storeSettings).values({ settingKey, settingValue, updatedBy: actorId }).onDuplicateKeyUpdate({ set: { settingValue, updatedBy: actorId } });
  }
  return getAdminSettings();
}

export async function upsertProduct(input: {
  id?: number;
  name: string;
  category: ProductCategory;
  price?: number | null;
  availability: boolean;
  stock?: number | null;
  unlimitedInventory?: boolean;
  featured?: boolean;
  menuOrder?: number;
  coverImage?: string | null;
  backgroundImage?: string | null;
  gallery?: string[] | null;
  imdbRating?: number | null;
  imdbId?: string;
  imdbUrl?: string;
  imdbTitle?: string;
  imdbYear?: string;
  storeAddedAt?: string;
  description?: string;
  genre?: string;
  platform?: string;
  size?: string;
  developer?: string;
  publisher?: string;
  releaseDate?: string;
}) {
  if (input.price !== null && input.price !== undefined && input.price < 0) throw new Error("Price cannot be negative");
  if (input.stock !== null && input.stock !== undefined && (!Number.isInteger(input.stock) || input.stock < 0)) throw new Error("Stock must be a non-negative integer");
  if (input.menuOrder !== undefined && (!Number.isInteger(input.menuOrder) || input.menuOrder < 0)) throw new Error("Menu order must be a non-negative integer");
  if (input.imdbRating !== null && input.imdbRating !== undefined && (input.imdbRating < 0 || input.imdbRating > 10)) throw new Error("IMDb rating must be between 0 and 10");
  const storeAddedAt = input.storeAddedAt ? new Date(`${input.storeAddedAt}T00:00:00.000Z`) : new Date();
  if (Number.isNaN(storeAddedAt.getTime())) throw new Error("Store added date must be a valid date");
  validateImdb(input.imdbId, input.imdbUrl);
  const db = await requireDb();
  const data = {
    name: input.name.trim(), category: input.category, price: input.price === null || input.price === undefined ? null : input.price.toFixed(2),
    availability: Boolean(input.availability && input.price !== null && input.price !== undefined), stock: input.stock ?? null,
    unlimitedInventory: Boolean(input.unlimitedInventory), featured: Boolean(input.featured), menuOrder: input.menuOrder ?? 0,
    coverImage: input.coverImage ?? null, backgroundImage: input.backgroundImage ?? null, gallery: input.gallery ?? null,
    description: input.description ? sanitizeRichText(input.description) : null, genre: input.genre ?? null, platform: input.platform ?? null,
    size: input.size ?? null, developer: input.developer ?? null, publisher: input.publisher ?? null, releaseDate: input.releaseDate ?? null,
    imdbId: input.imdbId ?? null, imdbUrl: input.imdbUrl ?? null, imdbRating: input.imdbRating === null || input.imdbRating === undefined ? null : input.imdbRating.toFixed(1), imdbTitle: input.imdbTitle ?? null, imdbYear: input.imdbYear ?? null, storeAddedAt,
  } as const;
  if (input.id) {
    await db.update(products).set(data).where(eq(products.id, input.id));
    return getProductById(input.id);
  }
  const [created] = await db.insert(products).values({ ...data, slug: `${slugify(input.name)}-${nanoid(5).toLowerCase()}` });
  return getProductById(Number(created.insertId));
}

export async function deleteProduct(id: number) {
  const db = await requireDb();
  await db.delete(products).where(eq(products.id, id));
  return { success: true };
}

const ALLOWED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/avif"]);

export async function uploadProductMedia(productId: number, files: Array<{ kind: "cover" | "gallery"; fileName: string; mimeType: string; data: string }>) {
  const db = await requireDb();
  const product = await getProductById(productId);
  if (!product) throw new Error("Product not found");
  if (files.length > 8) throw new Error("Upload up to 8 images at a time");
  const uploaded: Array<{ kind: "cover" | "gallery"; url: string }> = [];
  for (const file of files) {
    if (!ALLOWED_IMAGE_TYPES.has(file.mimeType)) throw new Error("Only JPG, PNG, WEBP, and AVIF images are supported");
    const match = file.data.match(/^data:[^;]+;base64,(.+)$/);
    if (!match) throw new Error("Invalid image payload");
    const buffer = Buffer.from(match[1], "base64");
    if (buffer.length > 8 * 1024 * 1024) throw new Error("Each image must be 8 MB or smaller");
    const extension = file.mimeType.split("/")[1] === "jpeg" ? "jpg" : file.mimeType.split("/")[1];
    const result = await storagePut(`gaming-pub/products/${productId}/${file.kind}-${nanoid(8)}.${extension}`, buffer, file.mimeType);
    uploaded.push({ kind: file.kind, url: result.url });
  }
  const gallery = Array.isArray(product.gallery) ? product.gallery.filter((value): value is string => typeof value === "string") : [];
  const cover = uploaded.find((file) => file.kind === "cover")?.url;
  const newGallery = [...gallery, ...uploaded.filter((file) => file.kind === "gallery").map((file) => file.url)];
  await db.update(products).set({ coverImage: cover ?? product.coverImage, gallery: newGallery }).where(eq(products.id, productId));
  return getProductById(productId);
}

export async function removeProductGalleryImage(productId: number, url: string) {
  const db = await requireDb();
  const product = await getProductById(productId);
  if (!product) throw new Error("Product not found");
  const gallery = Array.isArray(product.gallery) ? product.gallery.filter((value): value is string => typeof value === "string" && value !== url) : [];
  await db.update(products).set({ gallery }).where(eq(products.id, productId));
  return getProductById(productId);
}

export async function reorderGameMenu(items: Array<{ productId: number; menuOrder: number }>) {
  const db = await requireDb();
  await db.transaction(async (tx) => {
    for (const item of items) {
      if (!Number.isInteger(item.menuOrder) || item.menuOrder < 0) throw new Error("Invalid menu order");
      await tx.update(products).set({ menuOrder: item.menuOrder }).where(and(eq(products.id, item.productId), eq(products.category, "GAME")));
    }
  });
  return listAdminProducts();
}

function parseCsvLine(line: string) {
  const cells: string[] = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '"' && line[index + 1] === '"') { cell += '"'; index += 1; continue; }
    if (char === '"') { quoted = !quoted; continue; }
    if (char === "," && !quoted) { cells.push(cell.trim()); cell = ""; continue; }
    cell += char;
  }
  cells.push(cell.trim());
  return cells;
}

export async function importProductsCsv(csv: string) {
  const lines = csv.replace(/^\uFEFF/, "").split(/\r?\n/).filter((line) => line.trim());
  if (lines.length < 2) throw new Error("CSV must contain a header and at least one product row");
  const headers = parseCsvLine(lines[0]).map((header) => header.toLowerCase());
  if (!headers.includes("name") || !headers.includes("category")) throw new Error("CSV requires name and category columns");
  const imported: number[] = [];
  const errors: string[] = [];
  for (let index = 1; index < lines.length && index <= 500; index += 1) {
    const values = parseCsvLine(lines[index]);
    const row = Object.fromEntries(headers.map((header, column) => [header, values[column] ?? ""]));
    try {
      const category = row.category.toUpperCase() as ProductCategory;
      if (!["GAME", "MOVIE", "TV_SHOW", "HARDWARE", "OTHER"].includes(category)) throw new Error("invalid category");
      const price = row.price ? Number(row.price) : null;
      const stock = row.stock ? Number(row.stock) : null;
      const menuOrder = row.menuorder ? Number(row.menuorder) : 0;
      if (price !== null && !Number.isFinite(price)) throw new Error("invalid price");
      if (stock !== null && (!Number.isInteger(stock) || stock < 0)) throw new Error("invalid stock");
      if (!Number.isInteger(menuOrder) || menuOrder < 0) throw new Error("invalid menu order");
      const product = await upsertProduct({
        id: row.id ? Number(row.id) : undefined,
        name: row.name,
        category,
        price,
        availability: ["true", "1", "yes"].includes((row.availability ?? "").toLowerCase()),
        stock,
        unlimitedInventory: ["true", "1", "yes"].includes((row.unlimitedinventory ?? "").toLowerCase()),
        featured: ["true", "1", "yes"].includes((row.featured ?? "").toLowerCase()),
        menuOrder,
        coverImage: row.coverimage || undefined,
        gallery: row.gallery ? row.gallery.split("|").map((url) => url.trim()).filter(Boolean) : undefined,
        description: row.description || undefined,
        genre: row.genre || undefined,
        platform: row.platform || undefined,
        size: row.size || undefined,
        developer: row.developer || undefined,
        publisher: row.publisher || undefined,
        releaseDate: row.releasedate || undefined,
        imdbId: row.imdbid || undefined,
        imdbUrl: row.imdburl || undefined,
      });
      if (product) imported.push(product.id);
    } catch (error) {
      errors.push(`Row ${index + 1}: ${error instanceof Error ? error.message : "invalid row"}`);
    }
  }
  if (lines.length > 501) errors.push("Only the first 500 product rows were processed");
  return { imported: imported.length, errors };
}

export async function listAdminInventory() {
  const db = await requireDb();
  return db.select({ inventory, product: products }).from(inventory).innerJoin(products, eq(inventory.productId, products.id)).orderBy(asc(products.name));
}

export async function updateInventory(productId: number, stock: number, reserved = 0) {
  if (!Number.isInteger(stock) || stock < 0 || !Number.isInteger(reserved) || reserved < 0 || reserved > stock) throw new Error("Invalid inventory values");
  const db = await requireDb();
  await db.insert(inventory).values({ productId, stock, reserved }).onDuplicateKeyUpdate({ set: { stock, reserved } });
  await db.update(products).set({ stock, availability: stock > reserved }).where(eq(products.id, productId));
  return listAdminInventory();
}

export async function getCustomerAnalytics(userId: number, month: string) {
  const [year, monthNumber] = month.split("-").map(Number);
  if (!year || !monthNumber || monthNumber < 1 || monthNumber > 12) throw new Error("Month must be YYYY-MM");
  const start = new Date(Date.UTC(year, monthNumber - 1, 1));
  const end = new Date(Date.UTC(year, monthNumber, 1));
  const db = await requireDb();
  const rows = await db.select({ order: orders, item: orderItems, product: products }).from(orders).innerJoin(orderItems, eq(orders.id, orderItems.orderId)).innerJoin(products, eq(orderItems.productId, products.id)).where(and(eq(orders.userId, userId), eq(orders.status, "COMPLETED"), gte(orders.createdAt, start), lte(orders.createdAt, end)));
  const completedOrders = new Set(rows.map((row) => row.order.id));
  const result = { orders: completedOrders.size, productsPurchased: 0, totalSpent: 0, games: 0, movies: 0, series: 0, hardware: 0 };
  for (const row of rows) {
    result.productsPurchased += row.item.quantity;
    result.totalSpent += Number(row.item.subtotal);
    if (row.product.category === "GAME") result.games += row.item.quantity;
    if (row.product.category === "MOVIE") result.movies += row.item.quantity;
    if (row.product.category === "TV_SHOW") result.series += row.item.quantity;
    if (row.product.category === "HARDWARE") result.hardware += row.item.quantity;
  }
  return result;
}

export function buildWhatsAppMessage(input: { customerName: string; orderId: number; items: Array<{ productName: string; quantity: number; unitPrice: string | number }>; total: string | number; storageRequirement: string | null; language?: "en" | "ar"; template?: string }) {
  const language = input.language ?? "en";
  const storage = input.storageRequirement === "OWN_HDD" ? (language === "ar" ? "لدي محرك أقراص صلب خاص بي." : "I already have my own hard drive.") : (language === "ar" ? `متطلبات التخزين: ${input.storageRequirement ?? "غير محدد"}` : `Storage requirement: ${input.storageRequirement ?? "Not specified"}`);
  const items = input.items.map((item) => `- ${item.productName} × ${item.quantity} — ${Number(item.unitPrice).toFixed(2)} ${language === "ar" ? "جنيه مصري" : "EGP"}`).join("\n");
  const template = input.template ?? DEFAULT_WHATSAPP_TEMPLATES[language];
  return template.replaceAll("{{customerName}}", input.customerName).replaceAll("{{orderId}}", String(input.orderId)).replaceAll("{{items}}", items).replaceAll("{{total}}", Number(input.total).toFixed(2)).replaceAll("{{storage}}", storage);
}
