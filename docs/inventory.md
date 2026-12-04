# Inventory (`services/inventory`)

F&B product catalogue, recipes, purchasing and stock. Backend service +
screens inside the admin dashboard. The client's POS sells F&B and calls our
sale API to deduct stock. **F&B ordering in the customer app is out of scope.**

Source specs: `docs/reference/specs/FNB-Master-Concept.txt` (17-table draft),
`Product-Master.txt`, `Recipe.txt`; mockups `Cinema-FandB-*`, `Product-Master_-*`,
`*Goods-Receipt-Note*`. Use them for fields; follow this repo's conventions
(TenantId, PascalCase, paise, UTC) over the drafts' `FNB_` naming.

## Product catalogue
- `ProductCategory` (self-referencing for subcategory), `ProductType`
  (FINISHED, PREPARED, PACKAGED, RAW_MATERIAL, SEMI_FINISHED, PACKAGING, COMBO,
  CONSUMABLE) with **derived behaviour flags**: IsSellable, IsStockTracked,
  RecipeRequired, IsPurchasable, BatchTracked, ExpiryTracked, AllowVariants.
  Flags default from the type; an admin with `Inventory.edit` can override per product.
- `UnitOfMeasure` (global base units + tenant units), `UomConversion` (FromUom,
  ToUom, Factor as a decimal string → stored `DECIMAL(18,6)`; product-specific
  conversions allowed, e.g. 1 Bag of kernels = 25 Kg).
- `FnbBrand`, `Product` (Code auto, Name, DisplayName, CategoryId, SubCategoryId,
  ProductTypeId, BrandId, FoodType VEG/NON_VEG/EGG, BaseUomId, Description, IsActive)
- `ProductVariant` (SKU unique per tenant, Name, SalesUomId, ServingQty, ServingUomId,
  Barcode, MrpPaise for packaged, Calories, IsDefault)
- `ProductMedia`, `Allergen` (global), `ProductAllergen`, `ProductNutrition`
- `ComboComponent` (ComboProductId, ComponentVariantId, Qty) — a combo sells as
  one item and deducts its components.

**What is not on the product** (per the UX blueprint): selling price, cinema
availability, stock quantity, supplier, purchase rate, offers, tax rule.
Those live in their own tables below.

## Recipes / BOM
- `Recipe` (ProductId, Version, Status DRAFT/ACTIVE/RETIRED, EffectiveFromUtc,
  YieldQty, YieldUomId, ExpectedYieldQty → yield %), `RecipeIngredient`
  (IngredientProductId, Qty, UomId, WastagePercent), `RecipePreparationStep`,
  `RecipeVariantMap` (VariantId, PortionQty, PortionUomId — portion of the
  recipe yield a variant uses), `VariantPackaging` (VariantId, PackagingProductId, Qty).
- Recipe versions are immutable once active; a sale uses the version effective
  at sale time and stores the version id on the ledger rows.
- Recipe cost = Σ ingredient qty × latest weighted average cost (computed, not stored as truth).
- Allergens on a recipe product can be derived from ingredients (approve/override in UI).

## Menu & pricing (per cinema)
- `CinemaMenuItem` (CinemaId, VariantId, PricePaise, TaxRateBp (GST on F&B), IsAvailable,
  AvailableFrom/To times) — price is GST-inclusive; tax breakup stored on sale.
- The POS reads the menu through `GET /api/inventory/pos/menu?cinemaId=`.

## Stores & suppliers
- `Store` (CinemaId NULL for central warehouse, Name, Type CENTRAL/CINEMA/COUNTER)
- `StorageLocation` (StoreId, Name — Dry store A, Cold store…)
- `Supplier` (Name, GSTIN, StateId, address, contacts, PaymentTermsDays, IsActive)
- `SupplierProduct` (SupplierId, ProductId, LastRatePaise) — optional convenience

## Purchasing
- `PurchaseOrder` (PoNumber, SupplierId, StoreId, Status DRAFT/APPROVED/PARTIAL/CLOSED/CANCELLED,
  ExpectedDate) + `PurchaseOrderLine` (ProductId, Qty, UomId, RatePaise, TaxRateBp)
- `Grn` (GrnNumber, SupplierId, PurchaseOrderId NULL, StoreId, SupplierInvoiceNo,
  InvoiceDate, Status DRAFT/SUBMITTED/APPROVED/CANCELLED, ReceivedBy, transport fields
  as in the GRN mockup, attachments) + `GrnLine` (ProductId, BatchNo, MfgDate, ExpiryDate,
  OrderedQty, ReceivedQty, RejectedQty, FreeQty, UomId, RatePaise, DiscountPaise,
  TaxRateBp, LocationId)
- One simple approval step: SUBMITTED → APPROVED by a user with
  `Purchasing.edit` (not the submitter). **Stock moves only on APPROVED.**
  A multi-level workflow is out of scope.
- Batch + expiry required on lines whose product is batch/expiry tracked.
- `PurchaseReturn` + lines (against a GRN, reduces stock on approval).

## Stock
**`StockLedger` is the source of truth.** Every movement is an append-only row:

```
StockLedger BIGINT (TenantId, StoreId, LocationId NULL, ProductId, BatchId NULL,
                    QtyBase DECIMAL(18,4) — signed, in the product's base UOM,
                    UnitCostPaise, MovementType, RefType, RefId, RecipeId NULL,
                    AtUtc, ByUserId)
MovementType: GRN_IN, PURCHASE_RETURN_OUT, TRANSFER_OUT, TRANSFER_IN, SALE_OUT,
              SALE_REVERSAL_IN, WASTAGE_OUT, ADJUSTMENT_IN, ADJUSTMENT_OUT, OPENING_IN
```

`StockBalance (TenantId, StoreId, ProductId, BatchId NULL, QtyBase, AvgCostPaise)`
is updated **in the same transaction** as each ledger insert, with a conditional
UPDATE so stock can't go negative unless the store allows it:

```sql
UPDATE StockBalance SET QtyBase = QtyBase - @qty, UpdatedAtUtc = SYSUTCDATETIME()
 WHERE TenantId=@t AND StoreId=@s AND ProductId=@p AND (QtyBase >= @qty OR @allowNegative = 1);
-- 0 rows → 409 INSUFFICIENT_STOCK (unless allowNegative)
```

- Ledger rows are never updated or deleted; corrections are new rows.
- Quantities converted to the base UOM **once**, at the edge, using `UomConversion`.
- Batches: FEFO (first-expiry-first-out) when deducting batch-tracked items.
- Costing: weighted average per store (recomputed on GRN_IN / TRANSFER_IN).
- A nightly check (job) compares Σ ledger vs balance and logs any mismatch.

### Transfers, wastage, adjustments
- `StockTransfer` (FromStoreId, ToStoreId, Status DRAFT/DISPATCHED/RECEIVED/CANCELLED) + lines.
  DISPATCHED writes TRANSFER_OUT; RECEIVED writes TRANSFER_IN (received qty may differ → variance recorded).
- `StockAdjustment` (Reason WASTAGE/DAMAGE/EXPIRY/COUNT_CORRECTION, approval same as GRN).
- Physical count: enter counted qty → system creates the adjustment for the difference.

## POS sale API (for the client's POS)
- `POST /api/inventory/pos/sales` with `Idempotency-Key`. Body: cinemaId, storeId,
  lines `[{ variantId, qty }]`, payment mode, POS reference, optional bookingCode.
- Server prices lines from `CinemaMenuItem` (POS doesn't send prices — or if the
  client insists, it sends them and we validate they match), computes GST,
  stores `FnbSale` + `FnbSaleLine` (snapshot), and deducts stock:
  - packaged/finished: the variant's product qty
  - recipe products: each ingredient × portion ÷ yield, from the effective recipe version
  - packaging per variant (`VariantPackaging`)
  - combos: each component recursively (max depth 2)
- All in one transaction; one ledger insert batch per sale (no per-line round-trips).
- `POST /api/inventory/pos/sales/:id/void` — reversal rows (SALE_REVERSAL_IN), audited.
- Auth: partner API key of type POS, or staff JWT with `Inventory.edit` — see partner-api.md.

## Admin screens
Products (multi-step form per mockup), categories, UOM + conversions, recipes,
combos, menu & pricing per cinema, stores/locations, suppliers, PO, GRN (incl.
import from PO, barcode field), purchase returns, transfers, adjustments/wastage,
stock on hand (by store/product/batch), stock ledger with filters, expiry report.

## Tests
- Recipe deduction maths (yield, portion, packaging, combos), UOM conversion.
- Concurrent sales of the last unit → one succeeds when negative stock is not allowed.
- GRN approval twice → one stock movement. Sale replay with same key → one deduction.
- Ledger/balance consistency after a randomized sequence of movements.
