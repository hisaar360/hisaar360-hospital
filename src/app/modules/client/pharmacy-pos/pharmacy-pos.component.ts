import { CommonModule } from '@angular/common';
import {
  AfterViewInit,
  Component,
  HostListener,
  OnDestroy,
  OnInit,
  ViewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { finalize, firstValueFrom } from 'rxjs';
import { ToastrService } from 'ngx-toastr';
import {
  HMS_KEYBOARD_STANDARDS,
  HmsKeyboardService,
  HmsSelectKeyboardDirective,
} from '../../../core/keyboard';
import { printHtmlJob } from '../../../core/keyboard/print-job.util';
import { BackendService } from '../../../core/services/backend.service';
import { formatActiveCurrency } from '../../../core/services/currency.service';
import { ReceiptLetterheadCacheService } from '../../../core/services/receipt-letterhead-cache.service';
import { PharmacyDiscountSettingsCacheService } from '../../../core/services/pharmacy-discount-settings-cache.service';
import { HmsDocumentService } from '../../../core/services/hms-document.service';
import { resolveAssetUrl } from '../../../core/utils/asset.util';
import {
  MooliOfflineService,
  MooliQueuedWork,
} from '../../../core/services/mooli-offline.service';
import { MedicineCatalogCacheService } from '../../../core/services/medicine-catalog-cache.service';
import { PharmacySaleReturnModalComponent } from '../../../shared/components/pharmacy-sale-return-modal/pharmacy-sale-return-modal.component';
import { PharmacyOpenReturnModalComponent } from '../../../shared/components/pharmacy-open-return-modal/pharmacy-open-return-modal.component';
import {
  PharmacyPosBatchPickerComponent,
  PharmacyPosBatchPickResult,
} from '../../../shared/components/pharmacy-pos-batch-picker/pharmacy-pos-batch-picker.component';
import {
  CompanyProfile,
  ReceiptLetterheadSettings,
} from '../../../shared/models/company.model';
import {
  Appointment,
  Customer,
  CreateHeldSalePayload,
  CreateSalePayload,
  CreateSalesReturnPayload,
  HeldSale,
  Encounter,
  Patient,
  Prescription,
  ProductDiscountType,
  ProductCatalogItem,
  RegisterSession,
  RestoreHeldSaleResponse,
  Sale,
  SalePaymentMethod,
  SalesReturn,
  StockLot,
  Store,
  User,
} from '../../../shared/models/hospital.model';

import { prescriptionDispenseQty } from './prescription-dispense-qty';
import {
  getPharmacyExpiryTone,
  pharmacyExpiryBadgeClass,
  pharmacyExpiryLabel,
} from '../pharmacy-expiry.util';
import { formatDateShort } from '../pharmacy-admin.utils';
import {
  matchSaleLineIndex,
  optionalMongoId,
} from '../../../shared/utils/pharmacy-return-lines.util';

const POS_CATALOG_PAGE_SIZE = 500;
const POS_CATALOG_MAX_PAGES = 40;
const POS_SEARCH_LIMIT = 25;
const POS_SEARCH_DEBOUNCE_MS = 220;
const POS_TUTORIAL_STORAGE = 'hms-pharmacy-pos-tutorial-seen';
const POS_TUTORIAL_STEPS: Array<{
  target: string;
  title: string;
  text: string;
  place?: 'auto' | 'above' | 'below';
}> = [
  {
    target: 'pos-search',
    title: 'Search & barcode scan',
    text: 'Type medicine name / SKU or scan. Enter adds it and jumps to Qty → Price → Discount, then back to search. Empty search + Enter twice confirms a cash sale. Arrow keys move through cart, payment, Confirm Sale, Credit, and other dock controls.',
    place: 'below',
  },
  {
    target: 'pos-sync',
    title: 'Sync offline work',
    text: 'If you sold while offline, tap this to push pending sales when the connection is back.',
    place: 'below',
  },
  {
    target: 'pos-products',
    title: 'Medicine Catalog',
    text: 'Jump to Product Management to add medicines, barcodes, or stock.',
    place: 'below',
  },
  {
    target: 'pos-new-sale',
    title: 'New sale',
    text: 'Clears the current bill so you can start a fresh counter sale.',
    place: 'below',
  },
  {
    target: 'pos-hold',
    title: 'Hold sale',
    text: 'Park this bill temporarily if the customer steps away — restore it later from history.',
    place: 'below',
  },
  {
    target: 'pos-preview',
    title: 'Invoice preview',
    text: 'Preview the receipt before you take payment.',
    place: 'below',
  },
  {
    target: 'pos-history',
    title: 'Sale history',
    text: 'Open recent sales and held bills from this register.',
    place: 'below',
  },
  {
    target: 'pos-return',
    title: 'Return / refund',
    text: 'Process a return against a completed sale when medicines come back.',
    place: 'below',
  },
  {
    target: 'pos-reports',
    title: 'Reports',
    text: 'Open Pharmacy Reports for Today / Week / Month sales, medicine In/Out, and Medicine Performance charts. Dashboard KPIs deep-link here with the right period.',
    place: 'below',
  },
  {
    target: 'pos-shortcuts',
    title: 'Keyboard shortcuts',
    text: 'See and customize F-keys used for search, hold, checkout, and more.',
    place: 'below',
  },
  {
    target: 'pos-tutorial-btn',
    title: 'POS tutorial',
    text: 'Replay this walkthrough anytime from the graduation-cap icon.',
    place: 'below',
  },
  {
    target: 'pos-fullscreen',
    title: 'Full screen',
    text: 'Expand POS to full screen for counter use, or exit full screen when done.',
    place: 'below',
  },
  {
    target: 'pos-close-register',
    title: 'Close register',
    text: 'At shift end, count drawer cash and close the register from here.',
    place: 'below',
  },
  {
    target: 'pos-catalog',
    title: 'Medicine list',
    text: 'Browse store medicines here. Click a card to add it, or use search/scan above.',
    place: 'above',
  },
  {
    target: 'pos-checkout',
    title: 'Checkout dock',
    text: 'Totals, payment methods, and confirm billing live in this bottom dock.',
    place: 'above',
  },
];

interface PharmacyBillLine {
  sourceMedicineName: string;
  product: ProductCatalogItem;
  requestedQty: number;
  billQty: number;
  availableQty: number;
  unitPrice: number;
  discount: number;
  discountInput: number;
  discountType: ProductDiscountType;
  qtyBreakdown?: string;
  shortBy?: number;
  lotId?: string | null;
  lotNumber?: string | null;
  expiryDate?: string | null;
  nearExpiry?: boolean;
}

interface UnavailableMedicine {
  medicineName: string;
  requestedQty: number;
  reason: string;
  patientMessage: string;
  qtyBreakdown?: string;
}

interface ReceiptPreviewLine {
  name: string;
  sku: string;
  strength?: string;
  qty: number;
  discountLabel: string;
  unitPrice: number;
  discount: number;
  total: number;
}

interface ReceiptPreviewData {
  reference: string;
  saleDate: string;
  companyName: string;
  companyAddress: string;
  companyPhone: string;
  companyEmail: string;
  companyTaxNumber: string;
  companyLogoUrl: string;
  storeName: string;
  storeAddress: string;
  storePhone: string;
  cashierName: string;
  customerName: string;
  customerPhone?: string;
  paymentMethod: string;
  paymentStatus: string;
  items: ReceiptPreviewLine[];
  subtotal: number;
  discount: number;
  total: number;
  paidAmount: number;
  cashReceivedAmount: number;
  changeDueAmount: number;
  note: string;
  receiptLetterhead?: ReceiptLetterheadSettings;
}

interface PosShortcutDefinition {
  id: string;
  label: string;
  description: string;
  defaultCombo: string;
}

type PosKeyboardZone = 'search' | 'products' | 'cart' | 'actions';
type PharmacyPosPaymentMethod = SalePaymentMethod | 'credit';

interface PharmacyReportCard {
  label: string;
  value: string;
  tone?: 'neutral' | 'good' | 'warn';
  note?: string;
}

@Component({
  selector: 'app-pharmacy-pos',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    RouterLink,
    HmsSelectKeyboardDirective,
    PharmacySaleReturnModalComponent,
    PharmacyOpenReturnModalComponent,
    PharmacyPosBatchPickerComponent,
  ],
  templateUrl: './pharmacy-pos.component.html',
  styleUrl: './pharmacy-pos.component.scss',
})
export class PharmacyPosComponent implements OnInit, AfterViewInit, OnDestroy {
  @ViewChild(PharmacySaleReturnModalComponent)
  private saleReturnModal?: PharmacySaleReturnModalComponent;

  batchPickerOpen = false;
  batchPickerProduct: ProductCatalogItem | null = null;
  batchPickerLots: StockLot[] = [];
  batchPickerDefaultPrice = 0;
  batchPickerLoading = false;
  companyProfile: CompanyProfile | null = null;
  stores: Store[] = [];
  customers: Customer[] = [];
  products: ProductCatalogItem[] = [];
  billLines: PharmacyBillLine[] = [];
  unavailableMedicines: UnavailableMedicine[] = [];
  prescription: Prescription | null = null;
  /** Collect unpaid appointment consultation fee with this pharmacy visit. */
  collectConsultationFee = true;
  consultationFeeCollecting = false;
  selectedStoreId = '';
  selectedCustomerId = '';
  customerModalOpen = false;
  customerSaving = false;
  customerForm = { name: '', phone: '', city: '' };
  private prescriptionCustomerLinking = false;
  settlementMode: 'COUNTER' | 'ENCOUNTER' = 'COUNTER';
  selectedPatientId = '';
  selectedEncounterId = '';
  patients: Patient[] = [];
  openEncounters: Encounter[] = [];
  encountersLoading = false;
  prescriptionId = '';
  productSearch = '';
  /** Live API search hits (null = browse catalog list). */
  searchResults: ProductCatalogItem[] | null = null;
  searchLoading = false;
  scanResolving = false;
  showSearchDropdown = false;
  tutorialActive = false;
  tutorialOffer = false;
  tutorialStep = 0;
  tutorialRect: { top: number; left: number; width: number; height: number } | null = null;
  tutorialCardStyle: Record<string, string> = {};
  readonly tutorialSteps = POS_TUTORIAL_STEPS;
  /** Ensures first-visit offer is evaluated once (queryParamMap re-emits often). */
  private tutorialOfferChecked = false;
  isFullScreen = false;
  private searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private searchRequestSeq = 0;
  /** Double-Enter on empty search confirms cash sale. */
  private lastEmptySearchEnterAt = 0;
  private readonly emptySearchDoubleEnterMs = 650;
  /** Prevents two browser print dialogs from the same sale/print action. */
  private lastReceiptPrintAt = 0;
  paymentMethod: PharmacyPosPaymentMethod = 'cash';
  paidAmount = '0';
  cashReceivedAmount = '0';
  paymentCardLast4 = '';
  paymentBankName = '';
  paymentTransactionId = '';
  customDiscountPercent = '10';
  storesLoading = true;
  productsLoading = false;
  prescriptionLoading = false;
  saleSaving = false;
  /** Blocks a second Confirm until the current bill is queued and print has started. */
  checkoutInFlight = false;
  saleInvoiceNo = '';
  registerSession: RegisterSession | null = null;
  registerOpened = false;
  registerOpening = false;
  registerClosed = false;
  registerLoading = true;
  /** Avoid duplicate toasts when offline reopen loads catalog twice. */
  private offlineCatalogWarned = false;
  closeRegisterOpen = false;
  openRegisterModalOpen = false;
  closeRegisterSaving = false;
  saleHistoryOpen = false;
  saleHistoryLoading = false;
  heldSalesLoading = false;
  reportsOpen = false;
  recentSales: Sale[] = [];
  heldSales: HeldSale[] = [];
  saleReturnOpen = false;
  openReturnOpen = false;
  saleReturnInitialId: string | null = null;
  receiptPreviewOpen = false;
  receiptPreview: ReceiptPreviewData | null = null;
  shortcutInfoOpen = false;
  keyboardZone: PosKeyboardZone = 'search';
  selectedProductIndex = 0;
  selectedCartIndex = 0;
  selectedCartCellIndex = 0;
  selectedDockIndex = 0;
  shortcutBindings: Record<string, string> = {};
  private initialProductSearchFocused = false;
  private pendingPrintSearchFocus = false;
  private printSearchFocusAttempts = 0;
  private paidAmountTouched = false;
  private cashReceivedTouched = false;
  /** True while Paid is updated from cart refresh so ngModelChange does not lock it. */
  private syncingPaidAmount = false;
  /** Local-first: cached server qty adjusted by unsynced outbox deltas. */
  private pendingStockDeltas = new Map<string, number>();
  /** Lot-level pending deltas keyed by `${productId}:${lotId}`. */
  private pendingLotStockDeltas = new Map<string, number>();
  /** In-memory stock-options cache (hydrated from IndexedDB + live fetches). */
  private stockOptionsMemory = new Map<
    string,
    { lots: StockLot[]; fetchedAt: string }
  >();
  private stockRefreshTimer: ReturnType<typeof setInterval> | null = null;
  openingAmount: number | null = null;
  openingNote = '';
  closingAmount: number | null = null;
  closeNote = '';
  readonly shortcutDefinitions: PosShortcutDefinition[] = [
    {
      id: 'focusSearch',
      label: 'Focus Product Search',
      description: 'Jump to the search box to scan or search medicines.',
      defaultCombo: 'F2',
    },
    {
      id: 'focusProducts',
      label: 'Focus Catalog',
      description: 'Move keyboard control to the medicine catalog.',
      defaultCombo: 'F3',
    },
    {
      id: 'newSale',
      label: 'New Sale',
      description: 'Clear the current bill and start fresh.',
      defaultCombo: 'F6',
    },
    {
      id: 'recentTransactions',
      label: 'Sale History',
      description: 'Open the sale history panel.',
      defaultCombo: 'F7',
    },
    {
      id: 'holdSale',
      label: 'Hold Sale',
      description: 'Save the current cart as a held pharmacy sale.',
      defaultCombo: 'Ctrl+H',
    },
    {
      id: 'reports',
      label: 'Reports',
      description: 'Open pharmacy profit, loss, and stock summary.',
      defaultCombo: 'F8',
    },
    {
      id: 'cashPayment',
      label: 'Cash Payment',
      description: 'Set payment to cash and fill payable amount.',
      defaultCombo: 'F9',
    },
    {
      id: 'print',
      label: 'Print Receipt',
      description: 'Print the open receipt preview.',
      defaultCombo: 'F10',
    },
    {
      id: 'preview',
      label: 'Receipt Preview',
      description: 'Open receipt preview for the current bill.',
      defaultCombo: 'F12',
    },
    {
      id: 'closeRegister',
      label: 'Close Register',
      description: 'Open the close register dialog.',
      defaultCombo: 'Ctrl+Shift+L',
    },
    {
      id: 'shortcutInfo',
      label: 'Shortcut Controls',
      description: 'Open the shortcuts info and editor.',
      defaultCombo: 'Ctrl+/',
    },
  ];
  readonly sharedKeyboardStandards = HMS_KEYBOARD_STANDARDS;
  private keyboardUnregister: (() => void) | null = null;

  constructor(
    private route: ActivatedRoute,
    private router: Router,
    private backend: BackendService,
    readonly offline: MooliOfflineService,
    private readonly medicineCatalog: MedicineCatalogCacheService,
    private toastr: ToastrService,
    private keyboard: HmsKeyboardService,
    private docs: HmsDocumentService,
    private letterheadCache: ReceiptLetterheadCacheService,
    private discountSettingsCache: PharmacyDiscountSettingsCacheService,
  ) {}

  ngOnInit(): void {
    this.loadCompanyProfile();
    this.loadShortcutBindings();
    this.loadCustomers();
    this.loadPatients();
    void this.seedStoreBillSequence();
    this.keyboardUnregister = this.keyboard.register({
      id: 'pharmacy-pos',
      onKeydown: (event) => {
        this.handleKeyboardShortcuts(event);
        // Prefer explicit preventDefault from POS handlers over generic number/select helpers.
        return event.defaultPrevented;
      },
      onEscape: () => {
        if (this.batchPickerOpen) {
          this.closeBatchPicker();
          return true;
        }
        if (this.openReturnOpen) {
          this.closeOpenReturn();
          return true;
        }
        this.closeSaleReturn();
        this.closeReports();
        this.closeShortcutInfo();
        this.closeReceiptPreview();
        this.closeSaleHistory();
        this.closeCloseRegister();
        return true;
      },
    });
    this.route.queryParamMap.subscribe((params) => {
      this.prescriptionId = params.get('prescriptionId') || '';
      this.selectedStoreId =
        params.get('storeId') || this.getStoredUser()?.storeId || '';
      this.loadStores();
      this.loadProducts();
      this.refreshRegisterState();

      if (this.prescriptionId) {
        this.loadPrescription(this.prescriptionId);
      }

      if (params.get('tutorial') === '1') {
        this.tutorialOffer = false;
        this.markTutorialSeen();
        setTimeout(() => this.startTutorial(), 350);
        return;
      }

      // First visit only — evaluate once (queryParamMap re-emits on every param change).
      if (!this.tutorialOfferChecked) {
        this.tutorialOfferChecked = true;
        if (typeof localStorage !== 'undefined' && !localStorage.getItem(POS_TUTORIAL_STORAGE)) {
          this.tutorialOffer = true;
          this.markTutorialSeen();
        }
      }
    });

    this.refreshCurrentUser();
    void this.refreshPendingStockDeltas();
    void this.syncOfflineWork(false);
    this.startStockRefreshPoll();
  }

  ngAfterViewInit(): void {
    const storeId = this.currentStoreId();
    if (storeId) {
      this.saleReturnModal?.warmStoreCache(storeId);
    }
  }

  ngOnDestroy(): void {
    this.keyboardUnregister?.();
    this.keyboardUnregister = null;
    if (this.searchDebounceTimer) {
      clearTimeout(this.searchDebounceTimer);
      this.searchDebounceTimer = null;
    }
    if (this.stockRefreshTimer) {
      clearInterval(this.stockRefreshTimer);
      this.stockRefreshTimer = null;
    }
    this.clearTutorialLayout();
  }

  get activeTutorialStep() {
    return this.tutorialSteps[this.tutorialStep] || null;
  }

  get tutorialProgressLabel(): string {
    return `Step ${this.tutorialStep + 1} of ${this.tutorialSteps.length}`;
  }

  startTutorial(): void {
    this.tutorialOffer = false;
    this.tutorialActive = true;
    this.tutorialStep = 0;
    this.markTutorialSeen();
    this.positionTutorial();
  }

  dismissTutorialOffer(): void {
    this.tutorialOffer = false;
    this.markTutorialSeen();
  }

  skipTutorial(): void {
    this.finishTutorial(true);
  }

  nextTutorial(): void {
    if (this.tutorialStep >= this.tutorialSteps.length - 1) {
      this.finishTutorial(true);
      return;
    }
    this.tutorialStep += 1;
    this.positionTutorial();
  }

  prevTutorial(): void {
    if (this.tutorialStep <= 0) return;
    this.tutorialStep -= 1;
    this.positionTutorial();
  }

  finishTutorial(markSeen: boolean): void {
    this.tutorialActive = false;
    this.tutorialOffer = false;
    this.clearTutorialLayout();
    if (markSeen) {
      this.markTutorialSeen();
    }
  }

  private markTutorialSeen(): void {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(POS_TUTORIAL_STORAGE, '1');
    }
  }

  private positionTutorial(): void {
    const step = this.tutorialSteps[this.tutorialStep];
    if (!step || typeof document === 'undefined') {
      this.clearTutorialLayout();
      return;
    }

    requestAnimationFrame(() => {
      const el = document.querySelector(
        `[data-tour="${step.target}"]`,
      ) as HTMLElement | null;
      if (!el) {
        this.tutorialRect = null;
        this.tutorialCardStyle = {
          top: '20%',
          left: '50%',
          transform: 'translateX(-50%)',
          width: 'min(360px, calc(100vw - 24px))',
        };
        return;
      }

      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const rect = el.getBoundingClientRect();
      this.tutorialRect = {
        top: rect.top - 4,
        left: rect.left - 4,
        width: Math.max(rect.width + 8, 40),
        height: Math.max(rect.height + 8, 40),
      };

      const placeBelow =
        step.place === 'below' ||
        (step.place !== 'above' && rect.top < window.innerHeight / 2);
      const cardTop = placeBelow
        ? Math.min(rect.bottom + 12, window.innerHeight - 200)
        : Math.max(12, rect.top - 180);
      const cardLeft = Math.min(
        Math.max(12, rect.left),
        window.innerWidth - 372,
      );
      this.tutorialCardStyle = {
        top: `${cardTop}px`,
        left: `${cardLeft}px`,
        width: 'min(360px, calc(100vw - 24px))',
        transform: 'none',
      };
    });
  }

  private clearTutorialLayout(): void {
    this.tutorialRect = null;
    this.tutorialCardStyle = {};
  }

  @HostListener('window:focus')
  handleWindowFocus(): void {
    this.flushPendingPrintSearchFocus();
  }

  @HostListener('window:resize')
  handleWindowResize(): void {
    if (this.tutorialActive) this.positionTutorial();
  }

  @HostListener('document:fullscreenchange')
  handleFullscreenChange(): void {
    this.isFullScreen = !!document.fullscreenElement;
  }

  toggleFullScreen(): void {
    if (this.isFullScreen || document.fullscreenElement) {
      this.exitFullScreen();
      return;
    }
    this.enterFullScreen();
  }

  private enterFullScreen(): void {
    const elem = document.documentElement as HTMLElement & {
      mozRequestFullScreen?: () => Promise<void>;
      webkitRequestFullscreen?: () => Promise<void>;
      msRequestFullscreen?: () => Promise<void>;
    };
    const request =
      elem.requestFullscreen ||
      elem.mozRequestFullScreen ||
      elem.webkitRequestFullscreen ||
      elem.msRequestFullscreen;
    if (request) {
      void Promise.resolve(request.call(elem)).then(() => {
        this.isFullScreen = true;
      });
    }
  }

  private exitFullScreen(): void {
    const doc = document as Document & {
      mozCancelFullScreen?: () => Promise<void>;
      webkitExitFullscreen?: () => Promise<void>;
      msExitFullscreen?: () => Promise<void>;
    };
    const exit =
      doc.exitFullscreen ||
      doc.mozCancelFullScreen ||
      doc.webkitExitFullscreen ||
      doc.msExitFullscreen;
    if (exit) {
      void Promise.resolve(exit.call(doc)).then(() => {
        this.isFullScreen = false;
      });
    }
  }

  @HostListener('document:visibilitychange')
  handleVisibilityChange(): void {
    if (!document.hidden) {
      this.flushPendingPrintSearchFocus();
    }
  }

  @HostListener('window:storage', ['$event'])
  handleLetterheadStorage(event: StorageEvent): void {
    const companyId = this.letterheadCache.currentCompanyId() || this.companyProfile?._id || '';
    if (!companyId || event.key !== this.letterheadCache.storageKey(companyId)) {
      return;
    }
    this.applyCachedLetterhead();
  }

  private loadCompanyProfile(): void {
    this.applyCachedLetterhead();
    this.backend.getMyCompany().subscribe({
      next: (company) => {
        this.letterheadCache.write(company);
        this.discountSettingsCache.write(company);
        this.companyProfile = company;
      },
      error: () => {
        if (!this.letterheadCache.read(this.companyProfile?._id)) {
          this.companyProfile = null;
        }
      },
    });
  }

  private allowDiscountAnyMedicine(): boolean {
    return (
      Boolean(this.companyProfile?.pharmacyDiscountSettings?.allowDiscountAnyMedicine) ||
      this.discountSettingsCache.allowDiscountAnyMedicine(this.companyProfile?._id)
    );
  }

  private applyCachedLetterhead(): void {
    const letterhead = this.letterheadCache.read(this.companyProfile?._id);
    if (!letterhead || !this.companyProfile) {
      return;
    }
    this.companyProfile = {
      ...this.companyProfile,
      receiptLetterhead: letterhead,
    };
  }

  handleKeyboardShortcuts(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      // Escape is handled by HmsKeyboardService onEscape stack.
      return;
    }

    if (event.defaultPrevented) {
      return;
    }

    if (this.handleOverlayTab(event)) {
      return;
    }

    if (this.handleOverlayEnter(event)) {
      return;
    }

    const action = this.findShortcutAction(event);
    if (action) {
      event.preventDefault();
      this.runShortcutAction(action);
      return;
    }

    if (this.handleKeyboardNavigation(event)) {
      return;
    }
  }

  get canReadProducts(): boolean {
    return this.backend.hasPermission('products.read');
  }

  get canCreateSale(): boolean {
    return this.backend.hasPermission('sales.create');
  }

  get canReadSales(): boolean {
    return this.backend.hasPermission('sales.read');
  }

  get canReadRegister(): boolean {
    return this.backend.hasPermission('register_sessions.read');
  }

  get canOpenRegister(): boolean {
    return this.backend.hasPermission('register_sessions.open');
  }

  get canCloseRegister(): boolean {
    return this.backend.hasPermission('register_sessions.close');
  }

  get selectedStoreLabel(): string {
    const store = this.stores.find(
      (item) => item._id === this.currentStoreId(),
    );
    return store?.name || 'Assigned pharmacy store';
  }

  get subtotal(): number {
    return this.roundMoney(
      this.billLines.reduce((sum, line) => sum + this.lineTotal(line), 0),
    );
  }

  get totalDiscount(): number {
    return this.roundMoney(
      this.billLines.reduce(
        (sum, line) => sum + this.roundMoney(line.discount || 0),
        0,
      ),
    );
  }

  get totalQuantity(): number {
    return this.billLines.reduce(
      (sum, line) => sum + Number(line.billQty || 0),
      0,
    );
  }

  get linkedAppointment(): Appointment | null {
    const appt = this.prescription?.appointment;
    return appt && typeof appt === 'object' ? appt : null;
  }

  get consultationFeeAmount(): number {
    const appt = this.linkedAppointment;
    if (!appt) {
      return 0;
    }
    if (String(appt.paymentStatus || '').toLowerCase() === 'paid') {
      return 0;
    }
    const net = Number(
      appt.netFee ??
        Math.max(Number(appt.consultationFee || 0) - Number(appt.discount || 0), 0),
    );
    return Number.isFinite(net) && net > 0 ? this.roundMoney(net) : 0;
  }

  get consultationFeeDue(): boolean {
    return this.consultationFeeAmount > 0;
  }

  get consultationFeeIncluded(): number {
    return this.collectConsultationFee && this.consultationFeeDue
      ? this.consultationFeeAmount
      : 0;
  }

  get amountToCollect(): number {
    return this.roundMoney(this.subtotal + this.consultationFeeIncluded);
  }

  get payableAmount(): string {
    return this.subtotal.toFixed(2);
  }

  get consultationDoctorLabel(): string {
    return this.prescription?.doctor?.name || 'Doctor';
  }

  get consultationAppointmentNo(): string {
    return this.linkedAppointment?.appointmentNo || '—';
  }

  get readyForBilling(): boolean {
    return this.canCheckout;
  }

  get canCheckout(): boolean {
    return (
      this.canCreateSale &&
      this.registerOpened &&
      !this.registerClosed &&
      !this.consultationFeeCollecting &&
      !this.checkoutInFlight &&
      this.billLines.some((line) => line.billQty > 0) &&
      !!this.currentStoreId()
    );
  }

  get canCollectFeeOnly(): boolean {
    return (
      this.consultationFeeDue &&
      this.collectConsultationFee &&
      !this.consultationFeeCollecting &&
      !this.saleSaving &&
      !!this.linkedAppointment?._id
    );
  }

  get canPrintUnavailableSlip(): boolean {
    return Boolean(this.prescription) && this.unavailableMedicines.length > 0;
  }

  get cashierName(): string {
    return this.getStoredUser()?.name || 'Cashier';
  }

  get expectedClosingAmount(): number {
    const summary = this.registerSession?.summary;
    if (summary?.expectedCashInDrawer != null && summary.expectedCashInDrawer !== '') {
      const live = Number(summary.expectedCashInDrawer);
      if (Number.isFinite(live)) {
        return live;
      }
    }

    const opening = Number(this.registerSession?.openingAmount || 0) || 0;
    const cashSales = Number(summary?.cashSales || 0) || 0;
    const cashExpenses = Number(summary?.cashExpenses || 0) || 0;
    const cashRefunds = Number(summary?.cashRefunds || 0) || 0;
    return opening + cashSales - cashExpenses - cashRefunds;
  }

  get changeDueAmount(): number {
    if (this.paymentMethod !== 'cash') {
      return 0;
    }

    return Math.max(
      Number(this.cashReceivedAmount || this.paidAmount || 0) -
        this.amountToCollect,
      0,
    );
  }

  get totalStockUnits(): number {
    return this.products.reduce(
      (sum, product) => sum + this.productAvailableQty(product),
      0,
    );
  }

  get totalStockCostValue(): number {
    return this.products.reduce(
      (sum, product) =>
        sum + this.productAvailableQty(product) * this.productCost(product),
      0,
    );
  }

  get totalStockRetailValue(): number {
    return this.products.reduce(
      (sum, product) =>
        sum + this.productAvailableQty(product) * this.productPrice(product),
      0,
    );
  }

  get totalPotentialProfit(): number {
    return this.totalStockRetailValue - this.totalStockCostValue;
  }

  get registerSalesTotal(): number {
    return Number(this.registerSession?.summary?.totalSales || 0) || 0;
  }

  get registerCashSales(): number {
    return Number(this.registerSession?.summary?.cashSales || 0) || 0;
  }

  get registerSalesCount(): number {
    return Number(this.registerSession?.summary?.salesCount || 0) || 0;
  }

  get registerExpectedDrawer(): number {
    return this.expectedClosingAmount;
  }

  get grossProfitEstimate(): number {
    return this.recentSales.reduce((sum, sale) => {
      return (
        sum +
        (sale.items || []).reduce((saleSum, item) => {
          const matchedProduct = this.products.find(
            (product) => product._id === item.productId,
          );
          const qty = Number(item.qty || 0) || 0;
          const unitPrice = Number(item.unitPrice || 0) || 0;
          const costPrice = matchedProduct
            ? this.productCost(matchedProduct)
            : 0;
          return saleSum + qty * Math.max(unitPrice - costPrice, 0);
        }, 0)
      );
    }, 0);
  }

  get pharmacyReportCards(): PharmacyReportCard[] {
    return [
      {
        label: 'Available stock units',
        value: this.formatCompactNumber(this.totalStockUnits),
        note: 'Across the current pharmacy store catalog.',
      },
      {
        label: 'Stock cost value',
        value: this.formatCurrency(this.totalStockCostValue),
        note: 'Current medicine cost in hand.',
      },
      {
        label: 'Stock retail value',
        value: this.formatCurrency(this.totalStockRetailValue),
        tone: 'good',
        note: 'Selling value of the available stock.',
      },
      {
        label: 'Potential profit',
        value: this.formatCurrency(this.totalPotentialProfit),
        tone: this.totalPotentialProfit >= 0 ? 'good' : 'warn',
        note: 'Retail value minus cost value.',
      },
      {
        label: 'Register sales total',
        value: this.formatCurrency(this.registerSalesTotal),
        note: 'Based on the current register summary.',
      },
      {
        label: 'Gross profit estimate',
        value: this.formatCurrency(this.grossProfitEstimate),
        tone: this.grossProfitEstimate >= 0 ? 'good' : 'warn',
        note: 'Estimated from sales lines and product cost price.',
      },
    ];
  }

  get balanceDueAmount(): number {
    const paidTowardTotal =
      this.roundMoney(this.paidAmount) + this.consultationFeeIncluded;
    return Math.max(this.roundMoney(this.amountToCollect) - paidTowardTotal, 0);
  }

  get paymentStatusPreview(): 'paid' | 'partial' | 'unpaid' {
    const paidTowardTotal =
      this.roundMoney(this.paidAmount) + this.consultationFeeIncluded;
    const due = this.roundMoney(this.amountToCollect);
    if (paidTowardTotal <= 0) {
      return 'unpaid';
    }

    if (paidTowardTotal < due) {
      return 'partial';
    }

    return 'paid';
  }

  receiptBrandTitle(receipt: ReceiptPreviewData | null | undefined): string {
    const letterhead = this.activeReceiptLetterhead(receipt);
    return (
      letterhead?.brandTitle?.trim() || receipt?.companyName || 'Hisaar360 Pharmacy'
    );
  }

  receiptBrandSubtitle(receipt: ReceiptPreviewData | null | undefined): string {
    const letterhead = this.activeReceiptLetterhead(receipt);
    const subtitle = letterhead?.brandSubtitle?.trim() || '';
    if (!subtitle) {
      return '';
    }
    // Legacy default slogan — hide unless user re-saves a custom tagline.
    if (/^quality medicines for a health(y|ier) life\.?$/i.test(subtitle)) {
      return '';
    }
    if (this.sameReceiptText(subtitle, receipt?.storeName || '')) {
      return '';
    }
    return subtitle;
  }

  receiptHeaderNote(receipt: ReceiptPreviewData | null | undefined): string {
    return this.activeReceiptLetterhead(receipt)?.headerNote?.trim() || '';
  }

  receiptHeaderLines(receipt: ReceiptPreviewData | null | undefined): string[] {
    return (this.activeReceiptLetterhead(receipt)?.extraHeaderLines || [])
      .map((line) => String(line || '').trim())
      .filter(Boolean);
  }

  receiptHeaderDisplayLines(
    receipt: ReceiptPreviewData | null | undefined,
  ): string[] {
    if (!receipt) {
      return [];
    }

    // Only show lines the user configured — never auto-inject country/address
    // (e.g. "Pakistan") or blank tagline space.
    const subtitle = this.receiptBrandSubtitle(receipt);
    return this.uniqueReceiptLines([
      subtitle,
      this.receiptHeaderNote(receipt),
      ...this.receiptHeaderLines(receipt).filter(
        (line) => !this.isStoreHeaderLine(line, receipt),
      ),
      this.receiptContactLine(receipt),
      this.receiptTaxLine(receipt),
    ]);
  }

  receiptAddressLine(receipt: ReceiptPreviewData | null | undefined): string {
    if (!receipt) {
      return '';
    }

    const address = receipt.companyAddress || receipt.storeAddress || '';
    return this.sameReceiptText(address, this.receiptBrandSubtitle(receipt))
      ? ''
      : address;
  }

  receiptContactLine(receipt: ReceiptPreviewData | null | undefined): string {
    if (!receipt) {
      return '';
    }

    const configured =
      this.activeReceiptLetterhead(receipt)?.contactLine?.trim() || '';
    if (configured) {
      return configured;
    }

    return this.uniqueReceiptLines([
      receipt.companyPhone ? `Phone: ${receipt.companyPhone}` : '',
      receipt.companyEmail ? `Email: ${receipt.companyEmail}` : '',
      receipt.storePhone && receipt.storePhone !== receipt.companyPhone
        ? `Store: ${receipt.storePhone}`
        : '',
    ]).join(' | ');
  }

  receiptTaxLine(receipt: ReceiptPreviewData | null | undefined): string {
    return receipt?.companyTaxNumber
      ? `Tax / NTN: ${receipt.companyTaxNumber}`
      : '';
  }

  receiptFooterTitle(receipt: ReceiptPreviewData | null | undefined): string {
    return this.activeReceiptLetterhead(receipt)?.footerTitle?.trim() || '';
  }

  receiptFooterLines(receipt: ReceiptPreviewData | null | undefined): string[] {
    return (this.activeReceiptLetterhead(receipt)?.footerLines || [])
      .map((line) => String(line || '').trim())
      .filter(Boolean);
  }

  receiptLogoUrl(receipt: ReceiptPreviewData | null | undefined): string {
    const letterhead = this.activeReceiptLetterhead(receipt);
    if (!letterhead?.showLogo) {
      return '';
    }

    return resolveAssetUrl(letterhead.logoUrl?.trim() || receipt?.companyLogoUrl || '');
  }

  loadStores(): void {
    const user = this.getStoredUser();
    if (!this.backend.hasPermission('stores.read')) {
      if (!this.selectedStoreId && user?.storeId) {
        this.selectedStoreId = user.storeId;
      }
      this.stores = [];
      return;
    }

    // Offline: IndexedDB only — never wait on hanging getStores.
    if (!this.offline.online()) {
      void this.applyCachedStoresAndContinue(user?.storeId || '');
      return;
    }

    this.storesLoading = true;
    this.backend
      .getStores({
        limit: 100,
        isActive: true,
        hospitalId: user?.hospitalId || undefined,
      })
      .pipe(finalize(() => (this.storesLoading = false)))
      .subscribe({
        next: (result) => {
          this.stores = result.items || [];
          void this.offline.cacheValue(this.storesCacheKey(), this.stores);
          if (!this.selectedStoreId) {
            this.selectedStoreId = user?.storeId || this.stores[0]?._id || '';
            this.loadProducts();
            this.refreshRegisterState();
          }
        },
        error: () => {
          void this.applyCachedStoresAndContinue(user?.storeId || '');
        },
      });
  }

  loadProducts(): void {
    if (!this.canReadProducts) {
      this.products = [];
      this.rebuildPrescriptionBill();
      this.focusInitialProductSearch();
      return;
    }

    const storeId = this.currentStoreId();
    if (!storeId) {
      this.products = [];
      this.rebuildPrescriptionBill();
      this.focusInitialProductSearch();
      return;
    }

    this.searchResults = null;
    void this.medicineCatalog.ensureLoaded();
    void this.loadProductsCacheFirst(storeId);
  }

  /**
   * Paint IndexedDB catalog first so offline reopen never flashes stock 0.
   * Live fetch only replaces cache when it returns a non-empty catalog.
   */
  private async loadProductsCacheFirst(storeId: string): Promise<void> {
    this.productsLoading = true;
    try {
      const cached = await this.offline.readCachedValue<ProductCatalogItem[]>(
        this.productsCacheKey(storeId),
        [],
      );
      if (cached.length > 0) {
        this.products = cached;
        await this.refreshPendingStockDeltas();
        if (!this.saleInvoiceNo) {
          this.rebuildPrescriptionBill();
        }
        this.focusInitialProductSearch();
        // Catalog is usable from IndexedDB; live refresh can finish in background.
        this.productsLoading = false;
      }

      if (!this.offline.online()) {
        if (cached.length === 0) {
          this.products = [];
          if (!this.saleInvoiceNo) {
            this.rebuildPrescriptionBill();
          }
          if (!this.offlineCatalogWarned) {
            this.offlineCatalogWarned = true;
            this.toastr.warning(
              'Store stock is not cached yet. Open POS once while online to save stock and prices.',
            );
          }
        }
        await this.refreshPendingStockDeltas();
        this.prefetchStockOptionsForCatalog(storeId);
        return;
      }

      try {
        await this.offline.reconcileSavedQueuedSales();
        await this.refreshPendingStockDeltas();
        const items = await this.fetchAllStoreProducts(storeId);
        if (items.length > 0) {
          // Reject live catalogs that look empty of commerce when cache already has prices/qty.
          if (
            this.catalogHasCommerce(cached) &&
            !this.catalogHasCommerce(items)
          ) {
            // Keep painted cache; do not persist zeros.
          } else {
            this.products = items;
            await this.persistProductsCache(storeId);
            await this.refreshPendingStockDeltas();
            this.prefetchStockOptionsForCatalog(storeId);
            if (!this.saleInvoiceNo) {
              this.rebuildPrescriptionBill();
            }
          }
        } else if (cached.length === 0) {
          this.products = [];
        }
        // Empty live result must never wipe a good IndexedDB catalog.
      } catch (err) {
        if (cached.length === 0) {
          await this.loadCachedProducts(storeId, err);
        }
        // Keep already-painted cache; no toast storm when cache exists.
        await this.refreshPendingStockDeltas();
        this.prefetchStockOptionsForCatalog(storeId);
      }
    } finally {
      this.productsLoading = false;
      this.focusInitialProductSearch();
    }
  }

  /**
   * Write current catalog to IndexedDB.
   * Stores last known server/catalog fields only — pending outbox deltas are applied at display
   * time via productAvailableQty (avoids double-counting on reopen).
   */
  private async persistProductsCache(storeId?: string): Promise<void> {
    const id = storeId || this.currentStoreId();
    if (!id || !this.products.length) {
      return;
    }
    await this.offline.cacheValue(this.productsCacheKey(id), this.products);
  }

  /** Paginate store catalog so POS stock matches Inventory for every SKU. */
  private async fetchAllStoreProducts(storeId: string): Promise<ProductCatalogItem[]> {
    const collected: ProductCatalogItem[] = [];
    const seen = new Set<string>();

    for (let page = 1; page <= POS_CATALOG_MAX_PAGES; page += 1) {
      const result = await firstValueFrom(
        this.backend.getProducts({
          page,
          limit: POS_CATALOG_PAGE_SIZE,
          isActive: true,
          storeId,
        }),
      );
      const batch = Array.isArray(result?.items) ? result.items : [];
      for (const item of batch) {
        const id = String(item?._id || '');
        if (!id || seen.has(id)) {
          continue;
        }
        seen.add(id);
        collected.push(item);
      }

      const totalPages = Number(result?.pagination?.totalPages || 0);
      if (
        !batch.length ||
        (totalPages > 0 && page >= totalPages) ||
        batch.length < POS_CATALOG_PAGE_SIZE
      ) {
        break;
      }
    }

    return collected;
  }

  loadPrescription(id: string): void {
    this.prescriptionLoading = true;
    this.backend
      .getPrescription(id)
      .pipe(finalize(() => (this.prescriptionLoading = false)))
      .subscribe({
        next: (prescription) => {
          this.prescription = prescription;
          void this.offline.cacheValue(
            this.prescriptionCacheKey(id),
            prescription,
          );
          this.syncConsultationFeeCollectDefault(prescription);
          this.rebuildPrescriptionBill();
          const prescriptionPatientId = String(prescription.patientId || '').trim();
          if (prescriptionPatientId) {
            this.selectedPatientId = prescriptionPatientId;
            if (this.settlementMode === 'ENCOUNTER') {
              this.onSettlementPatientChange();
            }
          }
          this.ensureCustomerFromPrescription();
        },
        error: (err) => {
          void this.loadCachedPrescription(id, err);
        },
      });
  }

  refreshCurrentUser(): void {
    this.backend.getMe().subscribe({
      next: (user) => {
        localStorage.setItem('user', JSON.stringify(user));
        localStorage.setItem('role', user.role?.name || '');
        localStorage.setItem(
          'permissions',
          JSON.stringify(user.role?.permissions || []),
        );

        if (!this.selectedStoreId && user.storeId) {
          this.selectedStoreId = user.storeId;
          this.loadProducts();
          this.refreshRegisterState();
        }
      },
      error: () => {
        if (!this.stores.length) {
          this.loadStores();
        }
      },
    });
  }

  refreshRegisterState(): void {
    const storeId = this.currentStoreId();
    if (!storeId || !this.canReadRegister) {
      this.registerSession = null;
      this.registerOpened = false;
      this.registerClosed = false;
      if (!this.storesLoading) {
        this.registerLoading = false;
      }
      return;
    }

    // Offline: never call live register API (can hang on "Checking register...").
    if (!this.offline.online()) {
      this.registerLoading = true;
      void this.loadCachedRegisterState(storeId).finally(() => {
        this.registerLoading = false;
      });
      return;
    }

    this.registerLoading = true;
    this.backend
      .getCurrentRegister({ storeId })
      .pipe(finalize(() => (this.registerLoading = false)))
      .subscribe({
        next: (registerSession) => {
          this.registerSession = registerSession;
          this.registerOpened = registerSession?.status === 'open';
          this.registerClosed = registerSession?.status === 'closed';
          this.openRegisterModalOpen = !this.registerOpened;
          void this.offline.cacheValue(
            this.registerCacheKey(storeId),
            registerSession,
          );
          if (registerSession?.status === 'open') {
            this.openingAmount = Number(registerSession.openingAmount || 0);
          }
          this.loadRecentSales();
          this.focusInitialProductSearch();
        },
        error: () => {
          void this.loadCachedRegisterState(storeId);
        },
      });
  }

  openRegister(): void {
    if (!this.canOpenRegister) {
      return;
    }

    const storeId = this.currentStoreId();
    if (!storeId) {
      this.toastr.error('Select a pharmacy store before opening register.');
      return;
    }

    if (this.openingAmount === null || Number(this.openingAmount) < 0) {
      this.toastr.error('Enter opening balance before opening register.');
      return;
    }

    this.registerOpening = true;
    this.backend
      .openRegister({
        storeId,
        businessDate: this.todayValue(),
        openingAmount: Number(this.openingAmount || 0),
        openingNote: this.openingNote.trim() || undefined,
      })
      .pipe(finalize(() => (this.registerOpening = false)))
      .subscribe({
        next: (response) => {
          this.registerSession = response.data?.registerSession || null;
          this.registerOpened = this.registerSession?.status === 'open';
          this.registerClosed = false;
          this.openRegisterModalOpen = false;
          void this.offline.cacheValue(
            this.registerCacheKey(storeId),
            this.registerSession,
          );
          this.loadRecentSales();
          this.showPosMessage(
            `Register opened with ${this.formatCurrency(this.registerSession?.openingAmount || this.openingAmount || 0)}.`,
            'success',
          );
          this.focusProductSearch(true);
        },
        error: (err) => {
          this.toastr.error(err?.error?.message || 'Unable to open register.');
        },
      });
  }

  promptOpenRegister(): void {
    if (this.registerOpened) {
      return;
    }
    if (!this.canOpenRegister) {
      this.toastr.error('Missing permission: register_sessions.open');
      return;
    }
    this.openRegisterModalOpen = true;
  }

  openCloseRegister(): void {
    if (!this.registerSession) {
      return;
    }

    this.closingAmount = this.expectedClosingAmount;
    this.closeNote = '';
    this.closeRegisterOpen = true;
    this.focusOverlayControl('[data-kb-closing-amount]', true);
  }

  closeCloseRegister(): void {
    if (this.closeRegisterSaving) {
      return;
    }

    const wasOpen = this.closeRegisterOpen;
    this.closeRegisterOpen = false;
    if (wasOpen) {
      this.restoreSearchFocusAfterOverlayClose();
    }
  }

  async confirmCloseRegister(): Promise<void> {
    if (!this.canCloseRegister) {
      return;
    }

    if (!this.registerSession) {
      this.toastr.error('No open register session found.');
      return;
    }

    if (this.closingAmount === null || Number(this.closingAmount) < 0) {
      this.toastr.error('Enter closing cash amount.');
      return;
    }

    const storeId = this.currentStoreId();
    const queuedSales = (await this.offline.getQueuedWork('sale')).filter(
      (entry) =>
        (entry.payload as unknown as CreateSalePayload).storeId === storeId,
    );
    const queuedReturns = (await this.offline.getQueuedWork('sales_return')).filter(
      (entry) => String(entry.meta?.['storeId'] || '') === storeId || !entry.meta?.['storeId'],
    );
    const queuedReconciles = (await this.offline.getQueuedWork('sale_reconcile')).filter(
      (entry) => String(entry.meta?.['storeId'] || '') === storeId || !entry.meta?.['storeId'],
    );
    if (queuedSales.length > 0 || queuedReturns.length > 0 || queuedReconciles.length > 0) {
      const failedBills = queuedSales
        .filter((entry) => entry.status === 'failed')
        .map((entry) => {
          const payload = entry.payload as unknown as CreateSalePayload;
          return `${payload.counterBillNo || entry.localId || entry.id}${entry.error ? ` (${entry.error})` : ''}`;
        });
      this.toastr.error(
        failedBills.length
          ? `Sync failed for ${failedBills.join(', ')}. Fix or cancel those bills before closing register.`
          : 'Sync queued offline POS sales/returns before closing register.',
      );
      void this.syncOfflineWork(false);
      return;
    }

    if (!this.offline.online()) {
      this.toastr.error('Register can be closed after internet returns.');
      return;
    }

    this.closeRegisterSaving = true;
    this.backend
      .closeRegister(this.registerSession._id, {
        closingAmount: Number(this.closingAmount || 0),
        closeNote: this.closeNote.trim() || undefined,
      })
      .pipe(finalize(() => (this.closeRegisterSaving = false)))
      .subscribe({
        next: (response) => {
          this.registerSession =
            response.data?.registerSession || this.registerSession;
          void this.offline.cacheValue(
            this.registerCacheKey(this.currentStoreId()),
            this.registerSession,
          );
          this.registerOpened = false;
          this.registerClosed = true;
          this.closeRegisterOpen = false;
          this.openRegisterModalOpen = false;
          this.clearSale();
          this.loadRecentSales();
          this.showPosMessage('Register closed successfully.', 'success');
        },
        error: (err) => {
          this.toastr.error(err?.error?.message || 'Unable to close register.');
        },
      });
  }

  onStoreChange(): void {
    this.saleInvoiceNo = '';
    this.billLines = [];
    this.unavailableMedicines = [];
    this.selectedProductIndex = 0;
    this.loadProducts();
    this.refreshRegisterState();
  }

  onProductSearchFocus(): void {
    this.setKeyboardZone('search');
    if (this.productSearch.trim()) {
      this.showSearchDropdown = true;
    }
  }

  onProductSearchBlur(): void {
    // Delay so focus/mousedown on a suggestion can land before the list closes.
    setTimeout(() => {
      if (this.isSearchSuggestionFocused()) {
        return;
      }
      this.showSearchDropdown = false;
    }, 150);
  }

  onProductSearchChange(): void {
    this.selectedProductIndex = 0;
    this.clampKeyboardNavigationState();

    const raw = this.productSearch.trim();
    if (this.searchDebounceTimer) {
      clearTimeout(this.searchDebounceTimer);
      this.searchDebounceTimer = null;
    }

    if (!raw) {
      this.searchResults = null;
      this.searchLoading = false;
      this.showSearchDropdown = false;
      return;
    }

    // Instant local suggestions, then live store stock from API (debounced).
    this.searchResults = this.localProductMatches(raw).slice(0, POS_SEARCH_LIMIT);
    this.showSearchDropdown = true;
    this.scrollActiveSearchSuggestionIntoView();
    this.searchDebounceTimer = setTimeout(() => {
      this.searchDebounceTimer = null;
      void this.runCatalogSearch(raw);
    }, POS_SEARCH_DEBOUNCE_MS);
  }

  handleProductSearchKeydown(event: KeyboardEvent): void {
    const key = event.key;
    const suggestions = this.searchSuggestions();
    const hasQuery = Boolean(this.productSearch.trim());

    if (key === 'ArrowDown') {
      event.preventDefault();
      event.stopPropagation();
      if (hasQuery && suggestions.length) {
        this.showSearchDropdown = true;
        this.focusSearchSuggestion(
          Math.min(Math.max(this.selectedProductIndex, 0), suggestions.length - 1),
        );
        return;
      }
      if (this.billLines.length) {
        this.focusCartRow(0, true, this.cartQtyCellIndex());
        return;
      }
      if (this.filteredProducts().length) {
        this.focusProductCard(0);
      }
      return;
    }

    if (key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      if (!suggestions.length) {
        return;
      }
      this.showSearchDropdown = true;
      this.focusSearchSuggestion(suggestions.length - 1);
      return;
    }

    if (key === 'ArrowRight' && !hasQuery && this.billLines.length) {
      event.preventDefault();
      event.stopPropagation();
      this.focusCartRow(this.selectedCartIndex, true, this.cartQtyCellIndex());
      return;
    }

    if (key === 'Escape') {
      event.preventDefault();
      this.showSearchDropdown = false;
      return;
    }

    if (key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      void this.handleProductSearchEnter(event);
    }
  }

  searchSuggestions(): ProductCatalogItem[] {
    if (!this.productSearch.trim()) {
      return [];
    }
    return this.filteredProducts();
  }

  searchSuggestionActiveId(): string | null {
    if (!this.showSearchDropdown || !this.searchSuggestions().length) {
      return null;
    }
    return `pos-search-option-${this.selectedProductIndex}`;
  }

  selectSearchSuggestion(event: Event, product: ProductCatalogItem): void {
    event.preventDefault();
    this.mergeProductIntoCatalog(product);
    this.addProduct(product);
    this.showSearchDropdown = false;
  }

  handleSearchSuggestionKeydown(event: KeyboardEvent, index: number): void {
    const suggestions = this.searchSuggestions();
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      event.stopPropagation();
      this.focusSearchSuggestion(Math.min(index + 1, Math.max(suggestions.length - 1, 0)));
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      if (index <= 0) {
        this.showSearchDropdown = true;
        this.focusProductSearch(false);
        return;
      }
      this.focusSearchSuggestion(index - 1);
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      event.stopPropagation();
      const product = suggestions[index];
      if (product) {
        this.mergeProductIntoCatalog(product);
        void this.addProduct(product);
        this.showSearchDropdown = false;
      }
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.showSearchDropdown = false;
      this.focusProductSearch(false);
    }
  }

  async handleProductSearchEnter(event: Event): Promise<void> {
    event.preventDefault();
    if (this.scanResolving) return;

    const raw = this.productSearch.trim();
    if (!raw) {
      this.handleEmptySearchEnter();
      return;
    }

    this.lastEmptySearchEnterAt = 0;

    if (this.searchDebounceTimer) {
      clearTimeout(this.searchDebounceTimer);
      this.searchDebounceTimer = null;
    }

    // Prefer already-visible / highlighted suggestion — no extra API delay.
    const suggestions = this.searchSuggestions();
    if (suggestions.length) {
      const highlighted =
        suggestions[this.selectedProductIndex] || suggestions[0];
      if (highlighted) {
        this.mergeProductIntoCatalog(highlighted);
        this.addProduct(highlighted);
        this.showSearchDropdown = false;
        return;
      }
    }

    this.scanResolving = true;
    this.showSearchDropdown = true;
    try {
      const product = await this.resolveScannedOrSearchedProduct(raw);
      if (!product) {
        this.toastr.warning('No medicine found for this barcode / SKU / name in this store.');
        return;
      }
      this.mergeProductIntoCatalog(product);
      this.addProduct(product);
      this.searchResults = null;
      this.showSearchDropdown = false;
    } finally {
      this.scanResolving = false;
    }
  }

  /** Empty search: first Enter arms checkout, second Enter confirms cash sale. */
  private handleEmptySearchEnter(): void {
    if (!this.billLines.length) {
      this.lastEmptySearchEnterAt = 0;
      return;
    }

    const now = Date.now();
    const isDouble =
      this.lastEmptySearchEnterAt > 0 &&
      now - this.lastEmptySearchEnterAt <= this.emptySearchDoubleEnterMs;

    if (isDouble) {
      this.lastEmptySearchEnterAt = 0;
      if (!this.canCheckout) {
        this.toastr.warning('Sale is not ready to confirm yet.');
        return;
      }
      // Always cash Confirm Sale — never Credit on double-Enter.
      this.checkoutWith('cash');
      return;
    }

    this.lastEmptySearchEnterAt = now;
    this.toastr.info('Press Enter again to Confirm Sale (cash).', '', {
      timeOut: 1600,
    });
  }

  filteredProducts(): ProductCatalogItem[] {
    const raw = this.productSearch.trim();
    if (!raw) {
      return this.products.slice(0, 20);
    }

    if (this.searchResults) {
      return this.searchResults.slice(0, POS_SEARCH_LIMIT);
    }

    return this.localProductMatches(raw).slice(0, 20);
  }

  private async runCatalogSearch(raw: string): Promise<void> {
    const storeId = this.currentStoreId();
    const localHits = this.localProductMatches(raw).slice(0, POS_SEARCH_LIMIT);
    const keepHighlightId = this.highlightedSearchProductId();

    // Paint IndexedDB/in-memory hits immediately — don't wait on slow HTTP.
    this.searchResults = this.rankSearchHits(localHits, raw);
    this.restoreSearchHighlight(keepHighlightId);
    this.showSearchDropdown = true;
    this.clampKeyboardNavigationState();
    this.scrollActiveSearchSuggestionIntoView();

    if (!storeId || !this.canReadProducts || !this.offline.online()) {
      this.searchLoading = false;
      return;
    }

    const requestId = ++this.searchRequestSeq;
    this.searchLoading = true;
    try {
      const result = await firstValueFrom(
        this.backend.getProducts({
          search: raw,
          isActive: true,
          storeId,
          limit: POS_SEARCH_LIMIT,
        }),
      );
      if (requestId !== this.searchRequestSeq) return;
      if (this.productSearch.trim() !== raw) return;

      const items = result.items || [];
      // Keep in-memory POS catalog in sync with live inventory for searched SKUs.
      for (const item of items) {
        this.mergeProductIntoCatalog(item);
      }
      if (items.length) {
        void this.persistProductsCache(storeId);
      }

      const liveHighlightId = this.highlightedSearchProductId() || keepHighlightId;
      this.searchResults = this.rankSearchHits(items.length ? items : localHits, raw);
      this.restoreSearchHighlight(liveHighlightId);
      this.showSearchDropdown = true;
      this.clampKeyboardNavigationState();
      this.scrollActiveSearchSuggestionIntoView();
    } catch {
      if (requestId !== this.searchRequestSeq) return;
      // Keep the local hits already painted.
      const liveHighlightId = this.highlightedSearchProductId() || keepHighlightId;
      this.searchResults = this.rankSearchHits(localHits, raw);
      this.restoreSearchHighlight(liveHighlightId);
      this.showSearchDropdown = true;
      this.scrollActiveSearchSuggestionIntoView();
    } finally {
      if (requestId === this.searchRequestSeq) {
        this.searchLoading = false;
      }
    }
  }

  private async resolveScannedOrSearchedProduct(
    raw: string,
  ): Promise<ProductCatalogItem | null> {
    const localExact = this.findLocalExactCodeMatch(raw);
    if (localExact) return localExact;

    const storeId = this.currentStoreId();
    if (!storeId || !this.canReadProducts) {
      return this.localProductMatches(raw)[0] || null;
    }

    try {
      const byBarcode = await firstValueFrom(
        this.backend.getProducts({
          barcode: raw,
          isActive: true,
          storeId,
          limit: 5,
        }),
      );
      const barcodeHit = (byBarcode.items || []).find((item) =>
        this.isExactCodeMatch(item, raw),
      ) || byBarcode.items?.[0];
      if (barcodeHit) {
        this.mergeProductIntoCatalog(barcodeHit);
        return barcodeHit;
      }

      const bySku = await firstValueFrom(
        this.backend.getProducts({
          sku: raw.toUpperCase(),
          isActive: true,
          storeId,
          limit: 5,
        }),
      );
      const skuHit = (bySku.items || []).find((item) =>
        this.isExactCodeMatch(item, raw),
      ) || bySku.items?.[0];
      if (skuHit) {
        this.mergeProductIntoCatalog(skuHit);
        return skuHit;
      }

      const bySearch = await firstValueFrom(
        this.backend.getProducts({
          search: raw,
          isActive: true,
          storeId,
          limit: POS_SEARCH_LIMIT,
        }),
      );
      const ranked = this.rankSearchHits(bySearch.items || [], raw);
      for (const item of ranked) {
        this.mergeProductIntoCatalog(item);
      }
      this.searchResults = ranked;
      return ranked.find((item) => this.isExactCodeMatch(item, raw)) || ranked[0] || null;
    } catch {
      return this.findLocalExactCodeMatch(raw) || this.localProductMatches(raw)[0] || null;
    }
  }

  private rankSearchHits(
    items: ProductCatalogItem[],
    raw: string,
  ): ProductCatalogItem[] {
    return [...items].sort((a, b) => {
      const aExact = this.isExactCodeMatch(a, raw) ? 0 : 1;
      const bExact = this.isExactCodeMatch(b, raw) ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
      return this.productAvailableQty(b) - this.productAvailableQty(a);
    });
  }

  private localProductMatches(raw: string): ProductCatalogItem[] {
    const query = this.normalizeText(raw);
    if (!query) return this.products.slice(0, 20);

    const exact = this.products.filter((product) => this.isExactCodeMatch(product, raw));
    const partial = this.products.filter(
      (product) =>
        !this.isExactCodeMatch(product, raw) &&
        this.productSearchText(product).includes(query),
    );
    const fromStore = this.rankSearchHits([...exact, ...partial], raw);

    // Offline: only IndexedDB store rows (real price/qty). Medicine catalog has names only.
    if (!this.offline.online()) {
      return fromStore;
    }

    const seen = new Set(fromStore.map((item) => String(item._id)));

    // Online: hospital catalog fills name gaps while live store search is in flight.
    // Prefer store stock rows; never invent Rs 0 / Out of stock over a store hit.
    const fromCatalog = this.medicineCatalog
      .search(raw, POS_SEARCH_LIMIT)
      .filter((item) => {
        const id = String(item._id || '');
        if (!id || seen.has(id)) {
          return false;
        }
        seen.add(id);
        return true;
      })
      .map((item) => {
        const storeHit = this.products.find((p) => String(p._id) === String(item._id));
        return storeHit || item;
      });

    return this.rankSearchHits([...fromStore, ...fromCatalog], raw);
  }

  private findLocalExactCodeMatch(raw: string): ProductCatalogItem | null {
    return this.products.find((product) => this.isExactCodeMatch(product, raw)) || null;
  }

  private isExactCodeMatch(product: ProductCatalogItem, raw: string): boolean {
    const code = String(raw || '').trim();
    if (!code) return false;
    const barcode = String(product.barcode || '').trim();
    const sku = String(product.sku || '').trim();
    return (
      (!!barcode && barcode.toLowerCase() === code.toLowerCase()) ||
      (!!sku && sku.toLowerCase() === code.toLowerCase())
    );
  }

  private mergeProductIntoCatalog(product: ProductCatalogItem): void {
    if (!product?._id) return;
    const index = this.products.findIndex(
      (item) => String(item._id) === String(product._id),
    );
    if (index >= 0) {
      const existing = this.products[index];
      const nextPrice = this.preferCommerceNumber(
        product.sellingPrice,
        existing.sellingPrice,
      );
      const nextCost = this.preferCommerceNumber(
        product.costPrice,
        existing.costPrice,
      );
      const nextAvailable = this.preferCommerceNumber(
        product.availableQuantity ?? product.stockQuantity,
        existing.availableQuantity ?? existing.stockQuantity,
      );
      this.products[index] = {
        ...existing,
        ...product,
        sellingPrice: nextPrice as ProductCatalogItem['sellingPrice'],
        costPrice: nextCost as ProductCatalogItem['costPrice'],
        availableQuantity: nextAvailable as ProductCatalogItem['availableQuantity'],
        stockQuantity: nextAvailable as ProductCatalogItem['stockQuantity'],
      };
      this.products = [...this.products];
      return;
    }
    this.products = [product, ...this.products];
  }

  /** Keep existing non-zero price/qty when incoming payload is blank or zero. */
  private preferCommerceNumber(
    incoming: string | number | null | undefined,
    existing: string | number | null | undefined,
  ): string | number | null | undefined {
    const next = Number(incoming);
    const prev = Number(existing);
    if (incoming == null || incoming === '' || !Number.isFinite(next) || next === 0) {
      if (Number.isFinite(prev) && prev !== 0) {
        return existing;
      }
    }
    return incoming ?? existing;
  }

  /** True when any row has a positive selling price or available stock. */
  private catalogHasCommerce(items: ProductCatalogItem[]): boolean {
    return (items || []).some((item) => {
      const price = Number(item?.sellingPrice || 0) || 0;
      const qty =
        Number(item?.availableQuantity ?? item?.stockQuantity ?? 0) || 0;
      return price > 0 || qty > 0;
    });
  }

  private applyOptimisticStockDeltas(
    deltas: Array<{ productId: string; delta: number }>,
  ): void {
    if (!deltas?.length) {
      return;
    }

    let changed = false;
    for (const { productId, delta } of deltas) {
      const id = String(productId || '');
      const qtyDelta = Number(delta || 0);
      if (!id || !Number.isFinite(qtyDelta) || qtyDelta === 0) {
        continue;
      }

      const index = this.products.findIndex((item) => String(item._id) === id);
      if (index < 0) {
        continue;
      }

      const product = this.products[index];
      // Adjust catalog base qty only — pending outbox deltas stay separate.
      const baseQty =
        Number(product.availableQuantity ?? product.stockQuantity ?? 0) || 0;
      const nextQty = Math.max(0, baseQty + qtyDelta);
      this.products[index] = {
        ...product,
        availableQuantity: String(nextQty),
        stockQuantity: String(nextQty),
      };
      changed = true;
    }

    if (!changed) {
      return;
    }

    this.products = [...this.products];
    void this.persistProductsCache();
  }

  private refreshLocalStockAfterTransaction(): void {
    // Offline/slow: keep IndexedDB catalog; only pull live when online.
    if (this.offline.online()) {
      this.loadProducts();
      void this.medicineCatalog.refresh();
      return;
    }
    void this.refreshPendingStockDeltas();
    void this.persistProductsCache();
  }

  /** Keep POS stock aligned when returning to the tab after Inventory / Purchases. */
  @HostListener('document:visibilitychange')
  onDocumentVisibilityChange(): void {
    if (typeof document === 'undefined' || document.visibilityState !== 'visible') {
      return;
    }
    if (!this.currentStoreId() || !this.canReadProducts) {
      return;
    }
    this.loadProducts();
  }

  checkoutWith(method: SalePaymentMethod): void {
    this.paymentMethod = method;
    this.paidAmount = this.payableAmount;
    this.cashReceivedAmount = this.payableAmount;
    this.paidAmountTouched = false;
    this.cashReceivedTouched = false;
    this.confirmBilling();
  }

  /**
   * Confirm Sale button — always a paid sale.
   * If Payment dropdown / prior Credit click left method on credit, switch to cash
   * so Walk-in does not keep hitting "Select a customer…" toast.
   */
  confirmPaidSale(): void {
    if (this.paymentMethod === 'credit') {
      this.paymentMethod = 'cash';
      this.paidAmountTouched = false;
      this.cashReceivedTouched = false;
      this.paidAmount = this.payableAmount;
      this.cashReceivedAmount = this.payableAmount;
    }
    this.confirmBilling();
  }

  checkoutCredit(): void {
    this.paymentMethod = 'credit';
    this.paidAmount = '0';
    this.cashReceivedAmount = '0';
    this.paidAmountTouched = true;
    this.cashReceivedTouched = false;
    this.confirmBilling();
  }

  get selectedCustomer(): Customer | null {
    const id = String(this.selectedCustomerId || '').trim();
    if (!id) {
      return null;
    }
    return this.customers.find((item) => String(item._id) === id) || null;
  }

  trackByCustomerId(_index: number, customer: Customer): string {
    return String(customer?._id || '');
  }

  get customerCreditSummary(): {
    limit: number;
    outstanding: number;
    available: number;
    enabled: boolean;
  } | null {
    const customer = this.selectedCustomer;
    if (!customer) {
      return null;
    }
    const limit = Number(customer.creditLimit || 0);
    const outstanding = Number(customer.outstandingBalance ?? customer.openingBalance ?? 0);
    const available =
      customer.availableCredit != null && customer.availableCredit !== ''
        ? Number(customer.availableCredit || 0)
        : Math.max(limit - outstanding, 0);
    return {
      limit,
      outstanding,
      available: Number.isFinite(available) ? available : 0,
      enabled: limit > 0,
    };
  }

  get customerCreditHint(): string {
    const customer = this.selectedCustomer;
    if (!customer) {
      return this.paymentMethod === 'credit'
        ? 'Select a customer with a credit limit before using Credit.'
        : '';
    }
    const summary = this.customerCreditSummary;
    if (!summary || !summary.enabled) {
      return 'Credit not allowed for this customer (limit is 0).';
    }
    return `Limit ${this.formatMoney(summary.limit)} · Outstanding ${this.formatMoney(summary.outstanding)} · Remaining ${this.formatMoney(summary.available)}`;
  }

  onCustomerChange(): void {
    this.selectedCustomerId = String(this.selectedCustomerId || '').trim();
    this.refreshSelectedCustomerCredit();
  }

  private refreshSelectedCustomerCredit(): void {
    const customerId = String(this.selectedCustomerId || '').trim();
    if (!customerId || !this.backend.hasPermission('customers.read')) {
      return;
    }

    this.backend.getCustomerById(customerId).subscribe({
      next: (customer) => this.upsertCustomer(customer),
      error: () => undefined,
    });
  }

  private upsertCustomer(customer: Customer): void {
    if (!customer?._id) {
      return;
    }
    const id = String(customer._id);
    const next: Customer = { ...customer, _id: id };
    const index = this.customers.findIndex((item) => String(item._id) === id);
    if (index >= 0) {
      this.customers[index] = next;
      return;
    }
    this.customers = [next, ...this.customers];
  }

  formatMoney(value: number | string | null | undefined): string {
    return formatActiveCurrency(value, { fractionDigits: 2 });
  }

  private assertCustomerCreditAllowed(billTotal: number): string | null {
    if (billTotal <= 0) {
      return null;
    }
    if (!this.selectedCustomerId) {
      return 'Select a customer before creating a credit sale.';
    }
    const customer = this.selectedCustomer;
    if (!customer) {
      return 'Selected customer was not found. Refresh and try again.';
    }
    const limit = Number(customer.creditLimit || 0);
    if (limit <= 0) {
      return 'Credit not allowed for this customer (credit limit is 0).';
    }
    if (customer.availableCredit != null && customer.availableCredit !== '') {
      if (billTotal > Number(customer.availableCredit || 0)) {
        return `Credit limit exceeded. Available ${this.formatMoney(customer.availableCredit)}, bill ${this.formatMoney(billTotal)}.`;
      }
      return null;
    }
    const outstanding = Number(customer.outstandingBalance ?? customer.openingBalance ?? 0);
    if (outstanding + billTotal > limit) {
      return `Credit limit exceeded. Outstanding ${this.formatMoney(outstanding)} + bill ${this.formatMoney(billTotal)} > limit ${this.formatMoney(limit)}.`;
    }
    return null;
  }

  clearSale(): void {
    this.billLines = [];
    this.unavailableMedicines = [];
    this.prescription = null;
    this.collectConsultationFee = true;
    this.consultationFeeCollecting = false;
    this.selectedCustomerId = '';
    this.settlementMode = 'COUNTER';
    this.selectedPatientId = '';
    this.selectedEncounterId = '';
    this.openEncounters = [];
    this.prescriptionId = '';
    this.saleInvoiceNo = '';
    this.productSearch = '';
    this.searchResults = null;
    this.searchLoading = false;
    this.selectedProductIndex = 0;
    this.selectedCartIndex = 0;
    this.selectedCartCellIndex = 0;
    this.selectedDockIndex = 0;
    this.paidAmount = '0';
    this.cashReceivedAmount = '0';
    this.paymentMethod = 'cash';
    this.paymentCardLast4 = '';
    this.paymentBankName = '';
    this.paymentTransactionId = '';
    this.paidAmountTouched = false;
    this.cashReceivedTouched = false;
  }

  onCollectConsultationFeeToggle(): void {
    this.refreshPaidAmount();
  }

  collectConsultationFeeOnly(): void {
    if (!this.canCollectFeeOnly) {
      return;
    }
    void this.collectAndPrintConsultationInvoice();
  }

  printUnavailableSlip(): void {
    if (
      !this.canPrintUnavailableSlip &&
      this.billLines.length === 0 &&
      !this.consultationFeeDue
    ) {
      this.toastr.info('Nothing to print for this prescription.');
      return;
    }
    // Always surface unpaid Dr fee on the same slip when due.
    this.openReceiptPrintWindow(this.buildDispenseSlipReceipt());
  }

  printAndCollectFeeWhenNoMeds(): void {
    if (this.canCollectFeeOnly) {
      void this.collectAndPrintConsultationInvoice();
      return;
    }
    this.printUnavailableSlip();
  }

  private async collectAndPrintConsultationInvoice(): Promise<void> {
    const feeAmount = this.consultationFeeAmount;
    const collected = await this.collectLinkedAppointmentFee(false);
    if (collected == null) {
      // Collection failed or skipped — still print slip with fee due if any.
      if (this.unavailableMedicines.length || feeAmount > 0) {
        this.openReceiptPrintWindow(
          this.buildDispenseSlipReceipt(null, {
            feeAmount: feeAmount > 0 ? feeAmount : undefined,
            feePaid: false,
          }),
          true,
        );
      }
      return;
    }

    // One invoice: not-available medicines (if any) + Doctor consultation fee.
    this.openReceiptPrintWindow(
      this.buildDispenseSlipReceipt(null, {
        feeAmount: collected,
        feePaid: true,
      }),
      true,
    );
  }

  onPaymentMethodChange(): void {
    if (this.paymentMethod === 'credit') {
      this.paidAmount = '0';
      this.cashReceivedAmount = '0';
      this.paidAmountTouched = true;
      this.cashReceivedTouched = false;
      this.paymentCardLast4 = '';
      this.paymentBankName = '';
      this.paymentTransactionId = '';
      return;
    }

    if (this.paymentMethod !== 'card') {
      this.paymentCardLast4 = '';
    }
    if (this.paymentMethod !== 'bank') {
      this.paymentBankName = '';
    }
    if (!['bank', 'check', 'online', 'wallet'].includes(this.paymentMethod)) {
      this.paymentTransactionId = '';
    }

    this.paidAmountTouched = false;
    this.paidAmount = this.payableAmount;

    if (this.paymentMethod === 'cash') {
      if (!this.cashReceivedTouched) {
        this.cashReceivedAmount = this.amountToCollect.toFixed(2);
      }
    } else {
      this.cashReceivedAmount = this.paidAmount;
      this.cashReceivedTouched = false;
    }

    if (!this.paidAmountTouched) {
      this.paidAmount = this.payableAmount;
    }
  }

  onCardLast4Input(value: string): void {
    this.paymentCardLast4 = String(value || '')
      .replace(/\D/g, '')
      .slice(0, 4);
  }

  onPaidAmountChange(value: string): void {
    const normalized = this.normalizeMoneyInput(value, this.subtotal);
    this.paidAmount = String(normalized);
    if (!this.syncingPaidAmount) {
      this.paidAmountTouched = true;
    }

    if (this.paymentMethod === 'credit') {
      if (normalized > 0) {
        this.paymentMethod = 'cash';
      } else {
        this.cashReceivedAmount = '0';
        return;
      }
    }

    if (this.paymentMethod === 'cash') {
      this.cashReceivedAmount = String(
        Math.max(Number(this.cashReceivedAmount || 0), normalized),
      );
    } else {
      this.cashReceivedAmount = String(normalized);
    }
  }

  onCashReceivedAmountChange(value: string): void {
    const normalized = Math.max(Number(value || 0), 0);
    this.cashReceivedAmount = String(Number.isFinite(normalized) ? normalized : 0);
    this.cashReceivedTouched = true;
  }

  openSaleHistory(): void {
    this.saleHistoryOpen = true;
    this.loadRecentSales();
    this.loadHeldSales();
    this.focusOverlayControl('.sale-history-modal .modal-close');
  }

  closeSaleHistory(): void {
    const wasOpen = this.saleHistoryOpen;
    this.saleHistoryOpen = false;
    if (wasOpen) {
      this.restoreSearchFocusAfterOverlayClose();
    }
  }

  openSaleReturnPicker(): void {
    if (!this.registerSession || this.registerSession.status !== 'open') {
      this.showPosMessage(
        'Open the register before processing a sales return.',
        'warning',
      );
      return;
    }

    this.saleReturnInitialId = null;
    this.saleReturnOpen = true;
    this.focusOverlayControl('.psr-close');
  }

  openRandomReturn(): void {
    if (!this.offline.online()) {
      this.toastr.error('Internet is required for random / open returns.');
      return;
    }
    if (!this.registerSession || this.registerSession.status !== 'open') {
      this.showPosMessage(
        'Open the register before processing a random return.',
        'warning',
      );
      return;
    }

    if (!this.currentStoreId()) {
      this.showPosMessage('Select a store before processing a random return.', 'warning');
      return;
    }

    this.openReturnOpen = true;
    this.focusOverlayControl('.por-close');
  }

  closeOpenReturn(): void {
    const wasOpen = this.openReturnOpen;
    this.openReturnOpen = false;
    if (wasOpen && !this.saleHistoryOpen && !this.saleReturnOpen) {
      this.restoreSearchFocusAfterOverlayClose();
    }
  }

  onOpenReturnCompleted(salesReturn: SalesReturn): void {
    this.refreshLocalStockAfterTransaction();
    this.loadRecentSales();
    const direction = salesReturn.settlementDirection || 'even';
    const settleHint =
      direction === 'collect'
        ? `Received ${this.formatCurrency(salesReturn.collectAmount || 0)}`
        : direction === 'refund'
          ? `Refunded ${this.formatCurrency(salesReturn.refundAmount || 0)}`
          : 'Even exchange';
    this.showPosMessage(
      `Random return ${salesReturn.returnNo || salesReturn._id} completed. ${settleHint}.`,
      'success',
    );
  }

  openSaleReturn(sale: Sale): void {
    if (!this.registerSession || this.registerSession.status !== 'open') {
      this.showPosMessage(
        'Open the register before processing a sales return.',
        'warning',
      );
      return;
    }

    this.saleHistoryOpen = false;
    this.saleReturnInitialId = sale._id;
    this.saleReturnOpen = true;
    this.focusOverlayControl('.psr-close');
  }

  closeSaleReturn(): void {
    const wasOpen = this.saleReturnOpen;
    this.saleReturnOpen = false;
    this.saleReturnInitialId = null;

    if (wasOpen && !this.saleHistoryOpen) {
      this.restoreSearchFocusAfterOverlayClose();
    }
  }

  get recentLocalQueuedSales(): Sale[] {
    return this.recentSales.filter((sale) =>
      String(sale._id || '').startsWith('local-'),
    );
  }

  saleBillLabel(sale: Sale): string {
    const counter = String(sale.counterBillNo || '').trim();
    const invoice = String(sale.invoiceNo || '').trim();
    if (counter && invoice && counter !== invoice) {
      return `${counter} · ${invoice}`;
    }
    return counter || invoice;
  }

  onSaleReturnCompleted(salesReturn: SalesReturn): void {
    this.closeSaleHistory();
    void this.refreshPendingStockDeltas();
    this.refreshLocalStockAfterTransaction();
    this.loadRecentSales();
    const returnedSale = this.recentSales.find(
      (sale) => String(sale._id) === String(salesReturn.saleId || ''),
    );
    const localBillAdjusted = String(salesReturn.saleId || '').startsWith('local-');
    const creditCustomerId = returnedSale?.customerId || salesReturn.customerId;
    const unpaidCredit =
      returnedSale != null
        ? Number(returnedSale.paidAmount || 0) <= 0
        : Number(salesReturn.refundAmount || 0) <= 0;
    if (!localBillAdjusted && creditCustomerId && unpaidCredit) {
      this.adjustLocalCustomerCredit(creditCustomerId, -Number(salesReturn.total || 0));
    }
    if (this.offline.online() && creditCustomerId) {
      this.refreshSelectedCustomerCredit();
    }
    this.showPosMessage(
      `Sales return ${salesReturn.returnNo || salesReturn._id} completed successfully.`,
      'success',
    );
  }

  onVoidLocalSale(localSaleId: string): void {
    void this.voidLocalQueuedSale(localSaleId);
  }

  onQueueSalesReturn(event: {
    payload: CreateSalesReturnPayload;
    storeId: string;
    saleInvoiceNo: string;
  }): void {
    void this.queueLocalSalesReturn(event.payload, {
      storeId: event.storeId,
      saleInvoiceNo: event.saleInvoiceNo,
    });
  }

  openReports(): void {
    void this.router.navigate(['/pos-reports'], {
      queryParams: {
        storeId: this.currentStoreId() || undefined,
      },
    });
  }

  closeReports(): void {
    const wasOpen = this.reportsOpen;
    this.reportsOpen = false;
    if (wasOpen) {
      this.restoreSearchFocusAfterOverlayClose();
    }
  }

  openCurrentBillPreview(): void {
    if (!this.billLines.some((line) => line.billQty > 0)) {
      this.toastr.info('Add at least one medicine before previewing bill.');
      return;
    }

    this.showReceiptPreview(this.buildReceiptFromCurrentCart());
  }

  openSaleReceipt(sale: Sale): void {
    this.showReceiptPreview(this.buildReceiptFromSale(sale));
  }

  closeReceiptPreview(): void {
    const wasOpen = this.receiptPreviewOpen;
    this.receiptPreviewOpen = false;
    this.receiptPreview = null;
    if (wasOpen) {
      this.restoreSearchFocusAfterOverlayClose();
    }
  }

  openShortcutInfo(): void {
    this.shortcutInfoOpen = true;
    this.focusOverlayControl(
      '.modern-shortcuts-modal .modern-shortcut-inputs input',
      true,
    );
  }

  closeShortcutInfo(): void {
    const wasOpen = this.shortcutInfoOpen;
    this.shortcutInfoOpen = false;
    if (wasOpen) {
      this.restoreSearchFocusAfterOverlayClose();
    }
  }

  shortcutBinding(id: string): string {
    return this.shortcutBindings[id] || '';
  }

  updateShortcutBinding(id: string, value: string): void {
    this.shortcutBindings = {
      ...this.shortcutBindings,
      [id]: this.normalizeShortcutCombo(value),
    };
  }

  saveShortcutBindings(): void {
    const normalizedEntries = this.shortcutDefinitions.map(
      (definition) =>
        [
          definition.id,
          this.normalizeShortcutCombo(
            this.shortcutBindings[definition.id] || definition.defaultCombo,
          ),
        ] as const,
    );
    const normalizedBindings = Object.fromEntries(normalizedEntries);
    const collisions = this.findShortcutConflicts(normalizedBindings);

    if (collisions.length) {
      this.showPosMessage(
        `Shortcut conflict detected for ${collisions.join(', ')}. Give each action a unique key combo.`,
        'danger',
      );
      return;
    }

    this.shortcutBindings = normalizedBindings;
    localStorage.setItem(
      this.shortcutBindingsStorageKey(),
      JSON.stringify(this.shortcutBindings),
    );
    this.showPosMessage('POS keyboard shortcuts updated.', 'success');
    this.closeShortcutInfo();
  }

  resetShortcutBindings(): void {
    this.shortcutBindings = this.defaultShortcutBindings();
    localStorage.removeItem(this.shortcutBindingsStorageKey());
    this.showPosMessage('POS keyboard shortcuts reset to defaults.', 'success');
  }

  printReceipt(): void {
    if (!this.receiptPreview) {
      return;
    }

    this.openReceiptPrintWindow(this.receiptPreview);
  }

  async sendReceiptWhatsApp(): Promise<void> {
    if (!this.receiptPreview) {
      return;
    }

    const phone = this.docs.normalizeWhatsAppPhone(this.receiptPreview.customerPhone || '');
    if (!phone || phone.length < 10) {
      this.toastr.error(
        'Customer phone number missing. Select a customer/patient with WhatsApp number first.',
      );
      return;
    }

    const html = this.receiptHtml(this.receiptPreview);
    const prepareKey = `pos-receipt:${this.receiptPreview.reference || 'preview'}`;
    const toastRef = this.toastr.info('Preparing receipt image for WhatsApp…', undefined, {
      disableTimeOut: true,
    });

    try {
      const cached = this.docs.getPrepared(prepareKey);
      const result = cached?.blob
        ? await this.docs.deliverPreparedKey(prepareKey)
        : await this.docs.shareHtmlAsImage({
            html,
            fileName: `receipt-${this.receiptPreview.reference || 'sale'}.png`,
            title: this.receiptBrandTitle(this.receiptPreview),
            phone,
            documentLabel: 'Receipt',
            prepareKey,
            widthPx: 360,
            scale: 2,
          });

      this.toastr.clear(toastRef.toastId);
      const hint = this.docs.hintForResult(result, 'Receipt');
      if (result === 'failed') {
        this.toastr.error('Could not share receipt image on WhatsApp.');
        return;
      }
      if (result === 'popup_blocked') {
        this.toastr.warning(hint || 'WhatsApp popup blocked. Allow popups and try again.');
        if (this.docs.lastBlockedWhatsAppUrl) {
          this.docs.openWhatsAppDirect(this.docs.lastBlockedWhatsAppUrl);
        }
        return;
      }
      this.toastr.success(hint || 'Receipt image ready for WhatsApp.');
    } catch (error) {
      this.toastr.clear(toastRef.toastId);
      console.error(error);
      this.toastr.error('Could not create receipt image. Try Print Bill first, then WhatsApp again.');
    }
  }

  loadRecentSales(): void {
    if (!this.canReadSales) {
      this.recentSales = [];
      return;
    }

    const storeId = this.currentStoreId();
    if (!storeId) {
      this.recentSales = [];
      return;
    }

    // Keep ~30 days of invoices warm for offline Return Sale / invoice search.
    this.saleReturnModal?.warmStoreCache(storeId);

    if (!this.offline.online()) {
      this.saleHistoryLoading = true;
      void this.loadCachedRecentSales(storeId).finally(() => {
        this.saleHistoryLoading = false;
      });
      return;
    }

    this.saleHistoryLoading = true;
    this.backend
      .getSales({
        limit: 20,
        storeId,
        registerSessionId:
          this.registerSession?.status === 'open'
            ? this.registerSession._id
            : undefined,
      })
      .pipe(finalize(() => (this.saleHistoryLoading = false)))
      .subscribe({
        next: (result) => {
          void this.offline.cacheValue(
            this.recentSalesCacheKey(storeId),
            result.items || [],
          );
          void this.applyRecentSales(result.items || []);
          this.saleReturnModal?.warmStoreCache(storeId);
        },
        error: () => {
          void this.loadCachedRecentSales(storeId);
        },
      });
  }

  loadHeldSales(): void {
    if (!this.canReadSales) {
      this.heldSales = [];
      return;
    }

    const storeId = this.currentStoreId();
    if (!storeId) {
      this.heldSales = [];
      return;
    }

    this.heldSalesLoading = true;
    void this.readLocalHeldSales(storeId).then((localHolds) => {
      if (!this.offline.online()) {
        this.heldSales = localHolds;
        this.heldSalesLoading = false;
        return;
      }

      this.backend
        .listHeldSales({ limit: 20, storeId })
        .pipe(finalize(() => (this.heldSalesLoading = false)))
        .subscribe({
          next: (result) => {
            this.heldSales = [...localHolds, ...(result.items || [])];
          },
          error: () => {
            this.heldSales = localHolds;
          },
        });
    });
  }

  saleItemsSummary(sale: Sale): string {
    const count = sale.items?.length || 0;
    if (!count) {
      return 'No items';
    }

    const firstItem = sale.items[0]?.name || sale.items[0]?.sku || 'Item';
    return count === 1 ? firstItem : `${firstItem} +${count - 1} more`;
  }

  addProduct(product: ProductCatalogItem): void {
    void this.addProductFast(product);
  }

  private async addProductFast(product: ProductCatalogItem): Promise<void> {
    const availableQty = this.productAvailableQty(product);
    this.productSearch = '';
    this.searchResults = null;
    this.searchLoading = false;
    this.showSearchDropdown = false;
    this.selectedProductIndex = 0;
    this.lastEmptySearchEnterAt = 0;

    if (availableQty <= 0) {
      this.toastr.warning(
        `${this.productDisplay(product)} is out of stock. Tell the patient it is not available in this store.`,
      );
      this.focusProductSearch(true);
      return;
    }

    const storeId = this.currentStoreId();
    if (!storeId) {
      this.pushOrBumpBillLine(product, {
        unitPrice: this.productPrice(product),
        availableQty,
      });
      return;
    }

    // Memory → IndexedDB (fast) → then decide. Never wait on HTTP before UI.
    let cachedLots = this.getCachedNamedLots(storeId, product._id);
    if (!cachedLots) {
      cachedLots = await this.hydrateStockOptionsFromIdb(storeId, product._id);
    }

    if (cachedLots) {
      this.applyLotsToBillOrPicker(product, cachedLots, availableQty);
      if (this.offline.online()) {
        // Refresh quietly; don't re-open modal if cashier already picking.
        void this.refreshStockOptionsInBackground(product, storeId, false);
      }
      return;
    }

    // Cold cache: put the medicine on the bill immediately and load its batches
    // in the background, so adding a medicine never waits on the network.
    if (this.offline.online()) {
      this.pushOrBumpBillLine(product, {
        unitPrice: this.productPrice(product),
        availableQty,
      });
      void this.refreshStockOptionsInBackground(product, storeId, true);
      return;
    }

    // Offline + no cache: add without batch.
    this.pushOrBumpBillLine(product, {
      unitPrice: this.productPrice(product),
      availableQty,
    });
  }

  private applyLotsToBillOrPicker(
    product: ProductCatalogItem,
    lots: StockLot[],
    productAvailableQty: number,
  ): void {
    const namedLots = this.filterNamedAvailableLots(lots, product._id);
    const hasNearExpiry = namedLots.some((lot) => this.lotIsNearOrExpired(lot));

    if (namedLots.length >= 2 || hasNearExpiry) {
      this.batchPickerProduct = product;
      this.batchPickerLots = namedLots;
      this.batchPickerDefaultPrice = this.productPrice(product);
      this.batchPickerOpen = true;
      return;
    }

    if (namedLots.length === 1) {
      const lot = namedLots[0];
      this.pushOrBumpBillLine(product, {
        unitPrice: this.lotSellingPrice(lot, product),
        availableQty: Math.min(
          this.lotAvailableQty(product._id, lot),
          productAvailableQty,
        ),
        lotId: lot._id,
        lotNumber: lot.lotNumber || '',
        expiryDate: lot.expiryDate || null,
        nearExpiry: this.lotIsNearOrExpired(lot),
      });
      return;
    }

    this.pushOrBumpBillLine(product, {
      unitPrice: this.productPrice(product),
      availableQty: productAvailableQty,
    });
  }

  private softUpgradeBillLineWithLots(
    product: ProductCatalogItem,
    lots: StockLot[],
  ): void {
    const namedLots = this.filterNamedAvailableLots(lots, product._id);
    if (!namedLots.length) {
      return;
    }

    const lineIndex = this.billLines.findIndex(
      (line) =>
        line.product._id === product._id && !String(line.lotId || '').trim(),
    );
    if (lineIndex < 0) {
      // Line already has a batch, or user removed it — only open picker if multi-lot.
      if (
        namedLots.length >= 2 ||
        namedLots.some((lot) => this.lotIsNearOrExpired(lot))
      ) {
        // Avoid surprising modal after a no-batch add unless still no line for product.
        const hasAnyLine = this.billLines.some(
          (line) => line.product._id === product._id,
        );
        if (!hasAnyLine) {
          this.applyLotsToBillOrPicker(
            product,
            lots,
            this.productAvailableQty(product),
          );
        }
      }
      return;
    }

    if (
      namedLots.length >= 2 ||
      namedLots.some((lot) => this.lotIsNearOrExpired(lot))
    ) {
      // Remove provisional no-batch line and let cashier pick.
      this.billLines.splice(lineIndex, 1);
      this.refreshPaidAmount();
      this.applyLotsToBillOrPicker(
        product,
        lots,
        this.productAvailableQty(product),
      );
      return;
    }

    if (namedLots.length === 1) {
      const lot = namedLots[0];
      const line = this.billLines[lineIndex];
      line.lotId = lot._id;
      line.lotNumber = lot.lotNumber || '';
      line.expiryDate = lot.expiryDate || null;
      line.nearExpiry = this.lotIsNearOrExpired(lot);
      line.unitPrice = this.lotSellingPrice(lot, product);
      line.availableQty = Math.min(
        this.lotAvailableQty(product._id, lot),
        this.productAvailableQty(product),
      );
      line.billQty = Math.min(line.billQty, line.availableQty);
      this.syncLineDiscount(line);
      this.refreshPaidAmount();
    }
  }

  private async refreshStockOptionsInBackground(
    product: ProductCatalogItem,
    storeId: string,
    softUpgradeIfNeeded: boolean,
  ): Promise<void> {
    try {
      const result = await firstValueFrom(
        this.backend.getProductStockOptions(product._id, { storeId }),
      );
      const lots = result.lots || [];
      await this.writeStockOptionsCache(storeId, product._id, lots);
      if (this.batchPickerOpen && this.batchPickerProduct?._id === product._id) {
        this.batchPickerLots = this.filterNamedAvailableLots(lots, product._id);
      } else if (softUpgradeIfNeeded) {
        this.softUpgradeBillLineWithLots(product, lots);
      }
    } catch {
      // Keep cached / product-level fallback.
    }
  }

  private getCachedNamedLots(
    storeId: string,
    productId: string,
  ): StockLot[] | null {
    const cached = this.stockOptionsMemory.get(
      this.stockOptionsMemoryKey(storeId, productId),
    );
    return cached ? cached.lots : null;
  }

  private async hydrateStockOptionsFromIdb(
    storeId: string,
    productId: string,
  ): Promise<StockLot[] | null> {
    const key = this.stockOptionsCacheKey(storeId, productId);
    const stored = await this.offline.readCachedValue<{
      lots?: StockLot[];
      fetchedAt?: string;
    } | null>(key, null);
    if (!stored?.lots) {
      return null;
    }
    this.stockOptionsMemory.set(this.stockOptionsMemoryKey(storeId, productId), {
      lots: stored.lots,
      fetchedAt: stored.fetchedAt || new Date().toISOString(),
    });
    return stored.lots;
  }

  private async writeStockOptionsCache(
    storeId: string,
    productId: string,
    lots: StockLot[],
  ): Promise<void> {
    const fetchedAt = new Date().toISOString();
    this.stockOptionsMemory.set(this.stockOptionsMemoryKey(storeId, productId), {
      lots,
      fetchedAt,
    });
    await this.offline.cacheValue(this.stockOptionsCacheKey(storeId, productId), {
      lots,
      fetchedAt,
    });
  }

  private filterNamedAvailableLots(
    lots: StockLot[],
    productId: string,
  ): StockLot[] {
    return (lots || []).filter(
      (lot) =>
        String(lot.lotNumber || '').trim() &&
        this.lotAvailableQty(productId, lot) > 0,
    );
  }

  private lotAvailableQty(productId: string, lot: StockLot): number {
    const raw = Number(lot.availableQuantity ?? lot.quantity ?? 0) || 0;
    const lotId = String(lot._id || '').trim();
    const pending = lotId
      ? this.pendingLotStockDeltas.get(`${productId}:${lotId}`) || 0
      : 0;
    return Math.max(0, raw + pending);
  }

  private lotIsNearOrExpired(lot: StockLot): boolean {
    return (
      lot.nearExpiry === true ||
      getPharmacyExpiryTone(lot.expiryDate) === 'near' ||
      getPharmacyExpiryTone(lot.expiryDate) === 'expired'
    );
  }

  private stockOptionsMemoryKey(storeId: string, productId: string): string {
    return `${storeId}:${productId}`;
  }

  private stockOptionsCacheKey(storeId: string, productId: string): string {
    return this.offline.cacheKey('pos-stock-options', storeId, productId);
  }

  private prefetchStockOptionsForCatalog(storeId: string): void {
    if (!storeId) {
      return;
    }
    const candidates = [...this.products]
      .filter((product) => this.productAvailableQty(product) > 0)
      .slice(0, 25);

    // Warm memory from IndexedDB first (instant on reopen / after browser close).
    void (async () => {
      for (const product of candidates) {
        if (this.getCachedNamedLots(storeId, product._id)) {
          continue;
        }
        await this.hydrateStockOptionsFromIdb(storeId, product._id);
      }
    })();

    if (!this.offline.online()) {
      return;
    }

    let index = 0;
    const pump = () => {
      if (index >= candidates.length || !this.offline.online()) {
        return;
      }
      const product = candidates[index++];
      if (this.getCachedNamedLots(storeId, product._id)) {
        queueMicrotask(pump);
        return;
      }
      void firstValueFrom(
        this.backend.getProductStockOptions(product._id, { storeId }),
      )
        .then((result) =>
          this.writeStockOptionsCache(storeId, product._id, result.lots || []),
        )
        .catch(() => undefined)
        .finally(() => {
          window.setTimeout(pump, 120);
        });
    };
    window.setTimeout(pump, 400);
  }

  closeBatchPicker(): void {
    this.batchPickerOpen = false;
    this.batchPickerProduct = null;
    this.batchPickerLots = [];
    this.batchPickerDefaultPrice = 0;
    this.batchPickerLoading = false;
    this.focusProductSearch(true);
  }

  onBatchPicked(result: PharmacyPosBatchPickResult): void {
    const product = this.batchPickerProduct;
    const lot = result.lot;
    this.closeBatchPicker();
    if (!product || !lot) {
      return;
    }
    const availableQty = Math.min(
      this.lotAvailableQty(product._id, lot),
      this.productAvailableQty(product),
    );
    this.pushOrBumpBillLine(product, {
      unitPrice: result.unitPrice,
      availableQty,
      lotId: lot._id,
      lotNumber: lot.lotNumber || '',
      expiryDate: lot.expiryDate || null,
      nearExpiry: this.lotIsNearOrExpired(lot),
    });
  }

  lineExpiryLabel(line: PharmacyBillLine): string {
    return formatDateShort(line.expiryDate || null);
  }

  formatPosDate(value?: string | null): string {
    return formatDateShort(value || null);
  }

  private lotSellingPrice(lot: StockLot, product: ProductCatalogItem): number {
    const fromLot = Number(lot.sellingPrice ?? 0);
    if (Number.isFinite(fromLot) && fromLot > 0) {
      return fromLot;
    }
    return this.productPrice(product);
  }

  private pushOrBumpBillLine(
    product: ProductCatalogItem,
    options: {
      unitPrice: number;
      availableQty: number;
      lotId?: string | null;
      lotNumber?: string | null;
      expiryDate?: string | null;
      nearExpiry?: boolean;
    },
  ): void {
    const lotKey = String(options.lotId || '');
    const existingIndex = this.billLines.findIndex(
      (line) =>
        line.product._id === product._id &&
        String(line.lotId || '') === lotKey,
    );
    const existing = existingIndex >= 0 ? this.billLines[existingIndex] : null;
    const availableQty = Math.max(options.availableQty, 0);

    if (existing) {
      if (existing.billQty >= availableQty) {
        this.toastr.warning(
          `Only ${availableQty} in stock for ${this.productDisplay(product)}${
            options.lotNumber ? ` (batch ${options.lotNumber})` : ''
          }.`,
        );
        this.focusProductSearch(true);
        return;
      }
      existing.billQty = Math.min(existing.billQty + 1, availableQty);
      existing.availableQty = availableQty;
      this.syncLineDiscount(existing);
      this.refreshPaidAmount();
      this.focusCartRow(existingIndex, true, this.cartQtyCellIndex());
      return;
    }

    this.billLines.push({
      sourceMedicineName: product.name,
      product,
      requestedQty: 1,
      billQty: 1,
      availableQty,
      unitPrice: options.unitPrice,
      discount: 0,
      discountInput: 0,
      discountType:
        product.maxDiscountType === 'percentage' ? 'percentage' : 'amount',
      lotId: options.lotId || null,
      lotNumber: options.lotNumber || null,
      expiryDate: options.expiryDate || null,
      nearExpiry: Boolean(options.nearExpiry),
    });
    this.refreshPaidAmount();
    this.focusCartRow(this.billLines.length - 1, true, this.cartQtyCellIndex());
  }

  removeLine(index: number): void {
    this.billLines.splice(index, 1);
    this.refreshPaidAmount();
  }

  incrementLineQty(index: number): void {
    const line = this.billLines[index];
    if (!line) {
      return;
    }

    if (line.billQty >= Math.max(line.availableQty, 0)) {
      this.toastr.warning(this.stockShortageMessage(line));
      return;
    }

    line.billQty = Number(line.billQty || 0) + 1;
    this.onQtyChange(line);
  }

  decrementLineQty(index: number): void {
    const line = this.billLines[index];
    if (!line) {
      return;
    }

    line.billQty = Number(line.billQty || 0) - 1;
    this.onQtyChange(line);
  }

  onQtyChange(line: PharmacyBillLine): void {
    const qty = Number(line.billQty || 0);
    line.billQty = Math.max(0, Math.min(qty, Math.max(line.availableQty, 0)));
    this.syncLineDiscount(line);
    this.refreshPaidAmount();
  }

  onUnitPriceChange(line: PharmacyBillLine): void {
    line.unitPrice = Math.max(Number(line.unitPrice || 0), 0);
    this.syncLineDiscount(line);
    this.refreshPaidAmount();
  }

  lineTotal(line: PharmacyBillLine): number {
    const lineSubtotal = this.roundMoney(
      Number(line.billQty || 0) * Number(line.unitPrice || 0),
    );
    return this.roundMoney(
      Math.max(lineSubtotal - this.roundMoney(line.discount || 0), 0),
    );
  }

  itemDiscountEligible(index: number): boolean {
    if (this.allowDiscountAnyMedicine()) {
      return Boolean(this.billLines[index]);
    }
    return Boolean(this.billLines[index]?.product.discountEligible);
  }

  lineDiscountDisplayValue(index: number): number {
    return Number(this.billLines[index]?.discountInput || 0);
  }

  lineDiscountAmount(index: number): number {
    return Number(this.billLines[index]?.discount || 0);
  }

  lineDiscountLabel(index: number): string {
    return this.lineDiscountType(index) === 'percentage' ? '%' : 'Rs';
  }

  lineDiscountMaxValue(index: number): number {
    return this.lineDiscountType(index) === 'percentage'
      ? this.lineMaxDiscountPercent(index)
      : this.lineMaxDiscountAmount(index);
  }

  lineDiscountHint(index: number): string {
    const line = this.billLines[index];
    const product = line?.product;
    if (!product) {
      return '';
    }

    if (this.allowDiscountAnyMedicine()) {
      return 'Any discount up to line total';
    }

    if (!product.discountEligible) {
      return 'Discount locked for this product';
    }

    const maxAmount = this.lineMaxDiscountAmount(index);
    const maxPercent = this.lineMaxDiscountPercent(index);

    if (product.maxDiscountType === 'percentage') {
      return `Max ${this.formatNumber(maxPercent)}% (${this.formatCurrency(maxAmount)})`;
    }

    return `Max ${this.formatCurrency(maxAmount)} (${this.formatNumber(maxPercent)}%)`;
  }

  productDiscountSummary(product: ProductCatalogItem): string {
    if (this.allowDiscountAnyMedicine()) {
      return 'Discount allowed (store setting)';
    }
    if (!product.discountEligible) {
      return 'No discount';
    }

    const value = Number(product.maxDiscountValue || 0) || 0;
    return product.maxDiscountType === 'percentage'
      ? `Discount up to ${this.formatNumber(value)}%`
      : `Discount up to ${this.formatCurrency(value)}`;
  }

  updateLineDiscountInput(
    index: number,
    value: number | string | null | undefined,
  ): void {
    const line = this.billLines[index];
    if (!line) {
      return;
    }

    const requestedValue = this.normalizeDiscountInput(value, this.lineDiscountType(index));
    const maxAllowedValue = this.lineDiscountMaxValue(index);
    line.discountInput = this.normalizeDiscountInput(
      Math.min(requestedValue, maxAllowedValue),
      this.lineDiscountType(index),
    );
    this.syncLineDiscount(line);
    this.refreshPaidAmount();
  }

  handleLineDiscountKeydown(index: number, event: KeyboardEvent): void {
    if (!this.itemDiscountEligible(index)) {
      event.preventDefault();
      return;
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault();
      this.stepLineDiscount(index, 0.5);
      return;
    }

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      this.stepLineDiscount(index, -0.5);
    }
  }

  applyCustomPercentDiscount(): void {
    const percent = Number(this.customDiscountPercent || 0);
    if (!Number.isFinite(percent) || percent <= 0) {
      this.toastr.info('Enter a discount percentage greater than zero.');
      return;
    }

    this.applyPercentDiscount(percent);
  }

  private applyPercentDiscount(percent: number): void {
    const requestedPercent = this.normalizeDiscountInput(percent, 'percentage');
    let appliedCount = 0;

    this.billLines.forEach((line, index) => {
      if (
        (!this.allowDiscountAnyMedicine() && !line.product.discountEligible) ||
        Number(line.billQty || 0) <= 0
      ) {
        return;
      }

      if (line.discountType === 'percentage') {
        line.discountInput = this.normalizeDiscountInput(
          Math.min(requestedPercent, this.lineMaxDiscountPercent(index)),
          'percentage',
        );
      } else {
        const lineSubtotal = this.roundMoney(
          Number(line.billQty || 0) * Number(line.unitPrice || 0),
        );
        const requestedAmount = this.roundMoney(
          (lineSubtotal * requestedPercent) / 100,
        );
        line.discountInput = this.normalizeDiscountInput(
          Math.min(requestedAmount, this.lineMaxDiscountAmount(index)),
          'amount',
        );
      }

      this.syncLineDiscount(line);
      appliedCount += 1;
    });

    if (!appliedCount) {
      this.toastr.info(
        'No discount eligible medicine is currently in the bill.',
      );
      return;
    }

    this.refreshPaidAmount();
    this.toastr.success(
      `Applied ${requestedPercent}% to ${appliedCount} medicine(s) that allow discount.`,
    );
  }

  confirmBilling(): void {
    if (this.checkoutInFlight) {
      return;
    }

    if (!this.canCreateSale) {
      return;
    }

    this.checkoutInFlight = true;

    if (!this.registerSession || this.registerSession.status !== 'open') {
      this.checkoutInFlight = false;
      this.showPosMessage(
        'Open the register with opening balance before checkout.',
        'warning',
      );
      return;
    }

    const storeId = this.currentStoreId();
    if (!storeId) {
      this.checkoutInFlight = false;
      this.toastr.error('No pharmacy store is selected.');
      return;
    }

    const saleItems = this.billLines
      .filter((line) => line.billQty > 0)
      .map((line) => {
        const namedBatch = Boolean(String(line.lotNumber || '').trim());
        return {
          productId: line.product._id,
          qty: this.roundMoney(line.billQty),
          unitPrice: this.roundMoney(line.unitPrice || 0),
          discount: this.roundMoney(line.discount || 0),
          tax: 0,
          ...(namedBatch
            ? {
                lotId: line.lotId || undefined,
                lotNumber: line.lotNumber || undefined,
                expiryDate: line.expiryDate || undefined,
              }
            : {}),
        };
      });

    if (saleItems.length === 0) {
      this.checkoutInFlight = false;
      this.toastr.error('No available medicine is selected for billing.');
      return;
    }

    if (this.settlementMode === 'ENCOUNTER') {
      if (!this.selectedPatientId || !this.selectedEncounterId) {
        this.checkoutInFlight = false;
        this.toastr.error(
          'No open encounter exists for this patient. Use Counter Sale or create/open the appropriate clinical encounter first.',
        );
        return;
      }
    }

    // Confirm Sale (cash/card/etc) always pays the full bill. Credit button is the
    // only unpaid path — leftover Paid must never become a silent credit sale.
    if (this.settlementMode !== 'ENCOUNTER' && this.paymentMethod !== 'credit') {
      this.paidAmount = this.payableAmount;
      this.paidAmountTouched = false;
      if (this.paymentMethod !== 'cash') {
        this.cashReceivedAmount = this.paidAmount;
      }
    }

    if (
      this.settlementMode !== 'ENCOUNTER' &&
      this.paymentMethod === 'cash' &&
      this.roundMoney(this.cashReceivedAmount) < this.roundMoney(this.amountToCollect)
    ) {
      this.checkoutInFlight = false;
      this.toastr.error(
        `Cash received is short by ${this.formatCurrency(this.roundMoney(this.amountToCollect) - this.roundMoney(this.cashReceivedAmount))}.`,
      );
      return;
    }

    // Paid must never exceed the bill total by float noise (sale rejected).
    const billTotal = this.roundMoney(this.subtotal);
    const paidAmount =
      this.settlementMode === 'ENCOUNTER' || this.paymentMethod === 'credit'
        ? 0
        : Math.min(
            this.roundMoney(this.normalizeMoneyInput(this.paidAmount, this.subtotal)),
            this.roundMoney(billTotal),
          );

    if (this.settlementMode !== 'ENCOUNTER' && this.paymentMethod === 'credit') {
      const creditError = this.assertCustomerCreditAllowed(
        Number(this.payableAmount || 0),
      );
      if (creditError) {
        this.checkoutInFlight = false;
        this.toastr.error(creditError);
        return;
      }
    }

    const isPaidCounterSale =
      this.settlementMode !== 'ENCOUNTER' &&
      this.paymentMethod !== 'credit' &&
      paidAmount > 0;

    let paymentReferenceNo: string | undefined;
    let bankName: string | undefined;

    if (isPaidCounterSale && this.paymentMethod === 'card') {
      const last4 = String(this.paymentCardLast4 || '').replace(/\D/g, '');
      if (!/^\d{4}$/.test(last4)) {
        this.checkoutInFlight = false;
        this.toastr.error('Enter the last 4 digits of the card.');
        return;
      }
      paymentReferenceNo = last4;
    }

    if (isPaidCounterSale && this.paymentMethod === 'bank') {
      bankName = String(this.paymentBankName || '').trim();
      paymentReferenceNo = String(this.paymentTransactionId || '').trim();
      if (bankName.length < 2) {
        this.checkoutInFlight = false;
        this.toastr.error('Enter the bank name.');
        return;
      }
      if (paymentReferenceNo.length < 2) {
        this.checkoutInFlight = false;
        this.toastr.error('Enter the bank transaction ID.');
        return;
      }
    }

    if (isPaidCounterSale && this.paymentMethod === 'check') {
      paymentReferenceNo = String(this.paymentTransactionId || '').trim();
      if (paymentReferenceNo.length < 2) {
        this.checkoutInFlight = false;
        this.toastr.error('Enter the check / reference number.');
        return;
      }
    }

    if (
      isPaidCounterSale &&
      (this.paymentMethod === 'online' || this.paymentMethod === 'wallet')
    ) {
      paymentReferenceNo = String(this.paymentTransactionId || '').trim();
      if (paymentReferenceNo.length < 2) {
        this.checkoutInFlight = false;
        this.toastr.error('Enter the transaction ID.');
        return;
      }
    }

    const clientSaleId = this.offline.buildClientId();
    const payload: CreateSalePayload = {
      storeId,
      customerId: this.selectedCustomerId || undefined,
      saleDate: new Date().toISOString(),
      status: 'completed',
      registerSessionId: this.registerSession._id,
      items: saleItems,
      paidAmount,
      paymentMethod:
        this.settlementMode === 'ENCOUNTER' || this.paymentMethod === 'credit'
          ? undefined
          : this.paymentMethod,
      paymentReferenceNo,
      bankName,
      note: this.prescription
        ? `Pharmacy bill for prescription ${this.prescription._id}`
        : 'Pharmacy POS bill',
      settlementMode: this.settlementMode,
      patientId:
        this.settlementMode === 'ENCOUNTER'
          ? this.selectedPatientId
          : this.prescription?.patientId || this.selectedPatientId || undefined,
      encounterId: this.settlementMode === 'ENCOUNTER' ? this.selectedEncounterId : undefined,
      prescriptionId: this.prescription?._id || this.prescriptionId || undefined,
      attributedDoctorId: this.prescription?.doctorId || undefined,
      clientSaleId,
    };

    // Local-first: never block checkout on slow/offline HTTP.
    const shouldCollectFeeAfterSale =
      this.collectConsultationFee && this.consultationFeeDue;
    const pendingFeeAmount = this.consultationFeeDue
      ? this.consultationFeeAmount
      : 0;
    const hasUnavailableForSlip = this.unavailableMedicines.length > 0;
    const dispenseSlipBase =
      hasUnavailableForSlip || pendingFeeAmount > 0
        ? this.buildDispenseSlipReceipt(null, {
            feeAmount: pendingFeeAmount > 0 ? pendingFeeAmount : undefined,
            feePaid: false,
          })
        : null;

    void this.completeSaleLocalFirst(payload, {
      shouldCollectFeeAfterSale,
      dispenseSlipBase,
    }).finally(() => {
      this.checkoutInFlight = false;
    });
  }

  saveHeldSale(): void {
    if (!this.canCreateSale) {
      return;
    }

    const storeId = this.currentStoreId();
    if (!storeId) {
      this.toastr.error('No pharmacy store is selected.');
      return;
    }

    const items = this.buildSaleItemsFromCart();
    if (!items.length) {
      this.toastr.info('Add at least one medicine before holding the sale.');
      return;
    }

      const payload: CreateHeldSalePayload = {
        storeId,
        customerId: this.selectedCustomerId || undefined,
        items,
      note: this.prescription
        ? `Held pharmacy bill for prescription ${this.prescription._id}`
        : 'Held pharmacy POS bill',
    };

    if (!this.offline.online()) {
      void this.saveLocalHeldSale(payload);
      return;
    }

    this.saleSaving = true;
    this.backend
      .createHeldSale(payload)
      .pipe(finalize(() => (this.saleSaving = false)))
      .subscribe({
        next: (response) => {
          const heldSale = response.data;
          this.clearSale();
          this.loadHeldSales();
          this.showPosMessage(
            `Sale held successfully: ${heldSale?.holdNo || heldSale?._id || 'Hold created'}.`,
            'success',
          );
        },
        error: (err) => {
          if (this.offline.shouldQueue(err)) {
            void this.saveLocalHeldSale(payload);
            return;
          }
          this.toastr.error(err?.error?.message || 'Unable to hold pharmacy sale.');
        },
      });
  }

  resumeHeldSale(heldSale: HeldSale): void {
    if (this.isLocalHeldSale(heldSale._id)) {
      this.applyRestoredSalePayload({
        heldSale,
        salePayload: {
          storeId: heldSale.storeId,
          customerId: heldSale.customerId || undefined,
          saleDate: new Date().toISOString(),
          items: heldSale.items,
        },
      });
      void this.deleteLocalHeldSale(heldSale._id);
      this.closeSaleHistory();
      this.showPosMessage('Held sale loaded back into the cart.', 'success');
      return;
    }

    if (!this.offline.online()) {
      this.toastr.error('This held bill is on the server. Resume it when internet is back.');
      return;
    }

    this.backend.restoreHeldSale(heldSale._id).subscribe({
      next: (response) => {
        this.applyRestoredSalePayload(response);
        this.backend.deleteHeldSale(heldSale._id).subscribe({
          next: () => {
            this.heldSales = this.heldSales.filter((item) => item._id !== heldSale._id);
          },
        });
        this.closeSaleHistory();
        this.showPosMessage('Held sale loaded back into the cart.', 'success');
      },
      error: (err) => {
        this.toastr.error(err?.error?.message || 'Unable to restore held sale.');
      },
    });
  }

  deleteHeldSale(heldSale: HeldSale): void {
    if (this.isLocalHeldSale(heldSale._id)) {
      void this.deleteLocalHeldSale(heldSale._id).then(() => {
        this.showPosMessage('Held sale deleted successfully.', 'success');
      });
      return;
    }

    if (!this.offline.online()) {
      this.toastr.error('This held bill is on the server. Delete it when internet is back.');
      return;
    }

    this.backend.deleteHeldSale(heldSale._id).subscribe({
      next: () => {
        this.heldSales = this.heldSales.filter((item) => item._id !== heldSale._id);
        this.showPosMessage('Held sale deleted successfully.', 'success');
      },
      error: (err) => {
        this.toastr.error(err?.error?.message || 'Unable to delete held sale.');
      },
    });
  }

  submitSaleReturn(): void {
    this.saleReturnModal?.submit();
  }

  patientName(): string {
    const patient = this.prescription?.patient;
    return (
      [patient?.firstName, patient?.lastName].filter(Boolean).join(' ') || '-'
    );
  }

  resolvedCustomerName(): string {
    if (this.prescription) {
      return this.patientName() === '-' ? 'Walk-in' : this.patientName();
    }

    const customer = this.customers.find(
      (item) => item._id === this.selectedCustomerId,
    );
    return customer?.name || 'Walk-in';
  }

  resolvedCustomerPhone(): string {
    if (this.prescription?.patient?.phone) {
      return String(this.prescription.patient.phone || '').trim();
    }
    return String(this.selectedCustomer?.phone || '').trim();
  }

  canReturnSale(sale: Sale): boolean {
    return ['completed', 'returned'].includes(String(sale.status || 'completed'));
  }

  doctorName(): string {
    return this.prescription?.doctor?.name || '-';
  }

  stockLabel(product: ProductCatalogItem): string {
    const qty = this.productAvailableQty(product);
    return qty > 0 ? this.formatCompactNumber(qty) : 'Out of stock';
  }

  isOutOfStock(product: ProductCatalogItem): boolean {
    return this.productAvailableQty(product) <= 0;
  }

  lineIsShort(line: PharmacyBillLine): boolean {
    return Number(line.requestedQty || 0) > Number(line.billQty || 0);
  }

  stockShortageMessage(line: PharmacyBillLine): string {
    const need = Number(line.requestedQty || 0);
    const stock = Number(line.availableQty || 0);
    if (stock <= 0) {
      return `Out of stock. Tell the patient ${line.sourceMedicineName} is not available in this store.`;
    }
    const shortBy = Math.max(need - stock, 0);
    if (shortBy > 0) {
      return `Need ${need}, only ${stock} in stock. Tell the patient ${shortBy} cannot be dispensed today.`;
    }
    return `Only ${stock} in stock for this medicine.`;
  }

  formatCurrency(value: unknown): string {
    return formatActiveCurrency(value, { fractionDigits: 2 });
  }

  /** Thermal receipt amounts: number only (no Rs./symbol) so 58mm cells fit. */
  formatReceiptAmount(value: unknown): string {
    const amount = Number(value || 0);
    const safe = Number.isFinite(amount) ? amount : 0;
    return safe.toLocaleString('en-PK', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
      useGrouping: false,
    });
  }

  showReceiptTotalDiscount(
    receipt: ReceiptPreviewData | null | undefined = this.receiptPreview,
  ): boolean {
    return this.activeReceiptLetterhead(receipt)?.showTotalDiscount !== false;
  }

  formatCompactNumber(value: unknown): string {
    const amount = Number(value || 0);
    if (!Number.isFinite(amount)) {
      return '0';
    }

    const absolute = Math.abs(amount);
    if (absolute >= 100000) {
      const lacValue = absolute / 100000;
      const formatted =
        lacValue >= 10 ? lacValue.toFixed(1) : lacValue.toFixed(2);
      const cleaned = formatted
        .replace(/\.0+$/, '')
        .replace(/(\.\d*[1-9])0+$/, '$1');
      return `${amount < 0 ? '-' : ''}${cleaned} Lac`;
    }

    return amount.toLocaleString('en-PK', {
      minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
      maximumFractionDigits: 2,
    });
  }

  productDisplay(product: ProductCatalogItem): string {
    const strength = this.productStrengthLabel(product);
    return [product.name, strength ? `(${strength})` : '']
      .filter(Boolean)
      .join(' ');
  }

  productStrengthLabel(product: { strengthValue?: string | null; strengthUnit?: string | null } | null | undefined): string {
    const value = String(product?.strengthValue || '').trim();
    if (!value) {
      return '';
    }
    const unit = String(product?.strengthUnit || '').trim();
    return [value, unit].filter(Boolean).join(' ');
  }

  receiptMedicineLabel(item: { name?: string; strength?: string }): string {
    const name = String(item?.name || '').trim();
    const strength = String(item?.strength || '').trim();
    if (!strength) {
      return name;
    }
    const compact = (value: string) => value.replace(/\s+/g, '').toLowerCase();
    if (compact(name).includes(compact(strength))) {
      return name;
    }
    const gluedStrength = strength.replace(/ /g, '\u00A0');
    return `${name}\u00A0${gluedStrength}`.trim();
  }

  productBatchExpiryLabel(product: ProductCatalogItem): string {
    const expiry = product.earliestLotExpiry || product.expiryDate;
    const batch = product.nearestLotNumber || product.batchNumber;
    const parts = [
      batch ? `Batch ${batch}` : '',
      product.mfdDate ? `MFD ${this.formatProductDate(product.mfdDate)}` : '',
      expiry ? `Exp ${this.formatProductDate(expiry)}` : '',
    ];

    return parts.filter(Boolean).join(' · ');
  }

  productExpiryTone(product: ProductCatalogItem): string {
    return getPharmacyExpiryTone(product.earliestLotExpiry || product.expiryDate);
  }

  productExpiryBadgeClass(product: ProductCatalogItem): string {
    return pharmacyExpiryBadgeClass(getPharmacyExpiryTone(product.earliestLotExpiry || product.expiryDate));
  }

  productExpiryLabel(product: ProductCatalogItem): string {
    return pharmacyExpiryLabel(getPharmacyExpiryTone(product.earliestLotExpiry || product.expiryDate));
  }

  isNearExpiryProduct(product: ProductCatalogItem): boolean {
    const tone = this.productExpiryTone(product);
    return tone === 'near' || tone === 'expired';
  }

  private buildReceiptFromCurrentCart(): ReceiptPreviewData {
    const store = this.stores.find(
      (item) => item._id === this.currentStoreId(),
    );
    const rawSubtotal = this.billLines.reduce(
      (sum, line) =>
        sum + Number(line.billQty || 0) * Number(line.unitPrice || 0),
      0,
    );
    const paidAmount = this.roundMoney(this.paidAmount || this.subtotal || 0);
    const cashReceived =
      this.paymentMethod === 'cash'
        ? this.roundMoney(Math.max(Number(this.cashReceivedAmount || paidAmount), paidAmount))
        : paidAmount;

    return {
      reference: 'Preview',
      saleDate: new Date().toISOString(),
      companyName: this.companyProfile?.name || 'Hisaar360 Pharmacy',
      companyAddress: this.currentCompanyAddress(),
      companyPhone: this.companyProfile?.phone || '',
      companyEmail: this.companyProfile?.email || '',
      companyTaxNumber: this.companyProfile?.taxNumber || '',
      companyLogoUrl: this.companyProfile?.logoUrl || '',
      storeName: this.selectedStoreLabel,
      storeAddress: this.currentStoreAddress(),
      storePhone: store?.phone || '',
      cashierName: this.cashierName,
      customerName: this.resolvedCustomerName(),
      customerPhone: this.resolvedCustomerPhone(),
      paymentMethod: this.receiptPaymentMethodLabel(
        this.paymentMethod,
        this.paymentStatusPreview,
      ),
      paymentStatus: this.paymentStatusPreview,
      items: this.billLines
        .filter((line) => line.billQty > 0)
        .map((line) => ({
          name: line.product.name || 'Product',
          sku: line.product.sku || '',
          strength: this.productStrengthLabel(line.product),
          qty: Number(line.billQty || 0),
          discountLabel: this.receiptLineDiscountLabel(line),
          unitPrice: Number(line.unitPrice || 0),
          discount: Number(line.discount || 0),
          total: this.lineTotal(line),
        })),
      subtotal: this.roundMoney(rawSubtotal),
      discount: this.totalDiscount,
      total: this.subtotal,
      paidAmount,
      cashReceivedAmount: cashReceived,
      changeDueAmount:
        this.paymentMethod === 'cash'
          ? Math.max(cashReceived - this.subtotal, 0)
          : 0,
      note: this.prescription
        ? `Prescription ${this.prescription._id}`
        : 'POS sale preview',
      receiptLetterhead: this.receiptLetterheadSnapshot(),
    };
  }

  private buildSaleItemsFromCart() {
    return this.billLines
      .filter((line) => line.billQty > 0)
      .map((line) => {
        const namedBatch = Boolean(String(line.lotNumber || '').trim());
        return {
          productId: line.product._id,
          qty: this.roundMoney(line.billQty),
          unitPrice: this.roundMoney(line.unitPrice || 0),
          discount: this.roundMoney(line.discount || 0),
          tax: 0,
          ...(namedBatch
            ? {
                lotId: line.lotId || undefined,
                lotNumber: line.lotNumber || undefined,
                expiryDate: line.expiryDate || undefined,
              }
            : {}),
        };
      });
  }

  private buildReceiptFromSale(sale: Sale): ReceiptPreviewData {
    const store = this.stores.find((item) => item._id === sale.storeId);
    const paidAmount = Number(sale.paidAmount || 0);

    return {
      reference: sale.counterBillNo || sale.invoiceNo || sale._id,
      saleDate: sale.saleDate || sale.createdAt || new Date().toISOString(),
      companyName: this.companyProfile?.name || 'Hisaar360 Pharmacy',
      companyAddress: this.currentCompanyAddress(),
      companyPhone: this.companyProfile?.phone || '',
      companyEmail: this.companyProfile?.email || '',
      companyTaxNumber: this.companyProfile?.taxNumber || '',
      companyLogoUrl: this.companyProfile?.logoUrl || '',
      storeName: store?.name || this.selectedStoreLabel,
      storeAddress: [store?.address, store?.city].filter(Boolean).join(', '),
      storePhone: store?.phone || '',
      cashierName: this.cashierName,
      customerName: this.resolveSaleCustomerName(sale),
      customerPhone: this.resolveSaleCustomerPhone(sale),
      paymentMethod: this.resolveSalePaymentLabel(sale),
      paymentStatus: sale.paymentStatus,
      items: (sale.items || []).map((item) => ({
        name: item.name || 'Product',
        sku: item.sku || '',
        strength: this.productStrengthLabel(
          this.products.find((product) => product._id === item.productId),
        ),
        qty: Number(item.qty || 0),
        discountLabel: this.saleItemDiscountLabel(
          item,
          sale.items.indexOf(item),
        ),
        unitPrice: Number(item.unitPrice || 0),
        discount: Number(item.discount || 0),
        total: Number(item.total || 0),
      })),
      subtotal: Number(sale.subtotal || 0),
      discount: Number(sale.discount || 0),
      total: Number(sale.total || 0),
      paidAmount,
      cashReceivedAmount: paidAmount,
      changeDueAmount: 0,
      note: sale.note || '',
      receiptLetterhead: this.receiptLetterheadSnapshot(),
    };
  }

  private applyRestoredSalePayload(response: RestoreHeldSaleResponse): void {
    const payload = response.salePayload;
    const productMap = new Map(this.products.map((product) => [product._id, product]));

    this.clearSale();
    this.selectedCustomerId = payload.customerId ? String(payload.customerId) : '';
    payload.items.forEach((item) => {
      const product = productMap.get(item.productId);
      if (!product) {
        return;
      }

      const qty = Number(item.qty || 0) || 0;
      const discount = Number(item.discount || 0) || 0;
      const availableQty = this.productAvailableQty(product);
      const lotNumber = String(item.lotNumber || '').trim();
      const line: PharmacyBillLine = {
        sourceMedicineName: product.name,
        product,
        requestedQty: qty,
        billQty: Math.min(qty, Math.max(availableQty, 0)),
        availableQty,
        unitPrice: Number(item.unitPrice || this.productPrice(product) || 0),
        discount,
        discountInput: discount,
        discountType: 'amount',
        lotId: lotNumber ? item.lotId || null : null,
        lotNumber: lotNumber || null,
        expiryDate: lotNumber ? item.expiryDate || null : null,
        nearExpiry: lotNumber
          ? getPharmacyExpiryTone(item.expiryDate) === 'near' ||
            getPharmacyExpiryTone(item.expiryDate) === 'expired'
          : false,
      };
      this.syncLineDiscount(line);
      this.billLines.push(line);
    });

    this.refreshPaidAmount();
    if (this.billLines.length) {
      this.focusCartRow(0, true, 1);
    }
  }

  private openReceiptPrintWindow(
    receipt: ReceiptPreviewData,
    force = false,
  ): void {
    const now = Date.now();
    if (!force && now - this.lastReceiptPrintAt < 1200) {
      return;
    }
    this.lastReceiptPrintAt = now;

    const html = this.receiptHtml(receipt);
    const paperWidthMm =
      Number(this.activeReceiptLetterhead(receipt)?.paperWidthMm) || 58;
    this.receiptPreviewOpen = false;
    this.receiptPreview = null;

    const printed = printHtmlJob(html, {
      jobType: 'invoice',
      title: `Receipt — ${receipt.reference}`,
      paperWidthMm,
    });

    if (!printed) {
      this.lastReceiptPrintAt = 0;
      this.toastr.error('Unable to open the print dialog.');
      return;
    }

    this.toastr.info(
      `Print: paper ${paperWidthMm}mm · Margins = None · Scale = 100 · Headers OFF`,
      '',
      { timeOut: 8000 },
    );

    window.setTimeout(() => {
      window.focus();
      this.schedulePrintSearchFocus();
    }, 400);
  }

  private receiptHtml(receipt: ReceiptPreviewData): string {
    const brandTitle = this.receiptBrandTitle(receipt);
    const headerLines = this.receiptHeaderDisplayLines(receipt);
    const footerTitle = this.receiptFooterTitle(receipt);
    const footerLines = this.receiptFooterLines(receipt);
    const logoUrl = this.receiptLogoUrl(receipt);
    const lh = this.activeReceiptLetterhead(receipt);
    const paperMm = Number(lh?.paperWidthMm) || 58;
    const borderStyle = lh?.borderStyle || 'dashed';
    const border =
      borderStyle === 'none' ? 'none' : `1px ${borderStyle} #9ca3af`;
    const logoScale = Number(lh?.logoScale) || 1;
    const logoPx = Math.round(58 * logoScale);
    const fontHeader = Number(lh?.fontSizeHeader) || 18;
    const fontBody = Number(lh?.fontSizeBody) || 11;
    const fontFooter = Number(lh?.fontSizeFooter) || 10;
    const fontMedicine = Number(lh?.fontSizeMedicine) || fontBody;
    const fontAmount = Number(lh?.fontSizeAmount) || fontBody + 2;
    const fontMeta = Number(lh?.fontSizeMeta) || fontBody;
    const fontTerms = Number(lh?.fontSizeTerms) || fontFooter;
    const lineGap = Number.isFinite(Number(lh?.lineGap)) ? Number(lh?.lineGap) : 2;
    const weightHeader = lh?.fontWeightHeader === 'normal' ? 'normal' : 'bold';
    const weightBody = lh?.fontWeightBody === 'bold' ? 'bold' : 'normal';
    const weightFooter = lh?.fontWeightFooter === 'bold' ? 'bold' : 'normal';
    const weightMedicine = lh?.fontWeightMedicine === 'normal' ? 'normal' : 'bold';
    const weightAmount = lh?.fontWeightAmount === 'normal' ? 'normal' : 'bold';
    const weightMeta = lh?.fontWeightMeta === 'bold' ? 'bold' : 'normal';
    const weightTerms = lh?.fontWeightTerms === 'bold' ? 'bold' : 'normal';
    const termsText = this.resolveReceiptTermsText(lh?.termsText);
    const showTotalDiscount = lh?.showTotalDiscount !== false;
    // Always 4 columns + 58mm-safe sizing so amounts never clip/overlap on
    // narrow thermal paper (even if letterhead still says 80mm).
    const narrow = paperMm <= 58;
    const rows = receipt.items
      .map(
        (item) => `
        <tr>
          <td>
            <strong class="item-name">${this.escapeHtml(this.receiptMedicineLabel(item))}</strong>
          </td>
          <td class="qty">${item.qty}</td>
          <td class="amt">${this.formatReceiptAmount(item.unitPrice)}</td>
          ${showTotalDiscount ? `<td class="amt">${this.formatReceiptAmount(item.discount)}</td>` : ''}
          <td class="amt">${this.formatReceiptAmount(item.total)}</td>
        </tr>`,
      )
      .join('');

    // Fill printer paper width; never set @page size (driver fight / blank preview).
    // Thermal heads clip the right edge (~2–4mm). Always bias content left
    // (even if letterhead says 80mm while the physical roll is 58mm).
    const padLeft = '1.2mm';
    const padRight = '4mm';
    // Use settings sizes as-is — no min/max font clamps.
    const headerPx = fontHeader;
    const bodyPx = fontBody;
    const footerPx = fontFooter;
    const medicinePx = fontMedicine;
    const amountPx = fontAmount;
    const metaPx = fontMeta;
    const termsPx = fontTerms;
    const cellPx = bodyPx;
    // 5 columns (with Disc) on 58mm: shrink amount + header text so numbers
    // like 1395.00 stay inside their cell instead of clipping/overlapping.
    const amountCellPx = showTotalDiscount ? cellPx * 0.82 : cellPx;
    const headCellPx = showTotalDiscount ? cellPx * 0.85 : cellPx;
    const columnCss = showTotalDiscount
      ? `
            th:first-child, td:first-child { width: 33%; }
            th:nth-child(2), td:nth-child(2), .qty { width: 9%; text-align: center; white-space: nowrap; }
            th:nth-child(3), td:nth-child(3) { width: 19%; }
            th:nth-child(4), td:nth-child(4) { width: 17%; }
            th:nth-child(5), td:nth-child(5) { width: 22%; }`
      : `
            th:first-child, td:first-child { width: 46%; }
            th:nth-child(2), td:nth-child(2), .qty { width: 12%; text-align: center; white-space: nowrap; }
            th:nth-child(3), td:nth-child(3) { width: 21%; }
            th:nth-child(4), td:nth-child(4) { width: 21%; }`;
    const gap = lineGap;
    const logoPrintPx = Math.min(logoPx, narrow ? 34 : 44);
    const jameelFontUrl =
      typeof window !== 'undefined'
        ? `${window.location.origin}/assets/fonts/jameel-noori-nastaleeq/JameelNooriNastaleeqRegular.woff`
        : '/assets/fonts/jameel-noori-nastaleeq/JameelNooriNastaleeqRegular.woff';
    const discountTotalRow = showTotalDiscount
      ? `<div><span>Total Discount</span><strong>${this.formatReceiptAmount(receipt.discount)}</strong></div>`
      : '';

    return `
      <!doctype html>
      <html>
        <head>
          <meta charset="utf-8" />
          <title>${this.escapeHtml(receipt.reference)}</title>
          <style>
            @page { size: auto; margin: 0 !important; }
            * { box-sizing: border-box; }
            @font-face {
              font-family: "Jameel Noori Nastaleeq";
              font-style: normal;
              font-weight: 400;
              src: url("${jameelFontUrl}") format("woff");
              font-display: swap;
            }
            html, body {
              margin: 0 !important;
              padding: 0 !important;
              width: 100% !important;
              max-width: 100% !important;
              min-height: 1px !important;
              height: auto !important;
              overflow: visible !important;
              background: #fff;
              -webkit-print-color-adjust: exact;
              print-color-adjust: exact;
            }
            body {
              color: #111827;
              font-family: Arial, "Segoe UI", sans-serif;
              font-size: ${bodyPx}px;
              font-weight: ${weightBody};
            }
            .receipt {
              margin: 0;
              width: 100%;
              max-width: 100%;
              box-sizing: border-box;
              /* Extra right inset = content shifted left away from clip zone */
              padding: 0.8mm ${padRight} 10mm ${padLeft};
              overflow: hidden;
            }
            .center { text-align: center; }
            .logo { display: block; height: ${logoPrintPx}px; margin: 0 auto ${gap}px; max-width: 90%; object-fit: contain; }
            h1 { font-size: ${headerPx}px; font-weight: ${weightHeader}; margin: 0 0 ${gap}px; word-break: break-word; line-height: 1.15; }
            p { margin: ${gap}px 0; word-break: break-word; }
            .meta {
              border-bottom: ${border};
              border-top: ${border};
              margin: ${gap * 2}px 0;
              padding: ${gap * 2}px 0;
              font-size: ${metaPx}px;
              font-weight: ${weightMeta};
            }
            .meta div, .totals div {
              display: flex;
              justify-content: space-between;
              align-items: flex-start;
              gap: 3px;
              width: 100%;
              max-width: 100%;
              box-sizing: border-box;
            }
            .meta span, .totals span { flex: 0 0 auto; max-width: 40%; font-weight: ${weightMeta}; }
            .meta .meta-val, .totals strong {
              flex: 1 1 auto;
              min-width: 0;
              max-width: 58%;
              text-align: right;
              overflow-wrap: anywhere;
              word-break: break-word;
              padding-right: 0.5mm;
              font-weight: ${weightMeta};
            }
            .totals strong { font-weight: ${weightAmount}; }
            table {
              border-collapse: collapse;
              table-layout: fixed;
              width: 100%;
              max-width: 100%;
              box-sizing: border-box;
            }
            th, td {
              border: 1px solid #111827;
              font-size: ${cellPx}px;
              line-height: 1.15;
              padding: 1px 1px;
              text-align: left;
              vertical-align: top;
              overflow: hidden;
              overflow-wrap: anywhere;
              word-break: break-word;
            }
            .item-name {
              font-size: ${medicinePx}px;
              font-weight: ${weightMedicine};
              line-height: 1.12;
              white-space: normal;
              word-break: break-word;
            }
            ${columnCss}
            .amt {
              text-align: right;
              white-space: nowrap;
              overflow: hidden;
              font-variant-numeric: tabular-nums;
              font-size: ${amountCellPx}px;
              letter-spacing: ${showTotalDiscount ? '-0.02em' : '0'};
              max-width: 100%;
              padding-left: 0;
              padding-right: 1px;
            }
            th { font-size: ${headCellPx}px; }
            .totals {
              border-top: ${border};
              margin-top: ${gap * 2}px;
              padding-top: ${gap * 2}px;
              font-size: ${amountPx}px;
              font-weight: ${weightAmount};
            }
            .grand { font-size: ${amountPx}px; font-weight: ${weightAmount}; }
            .foot {
              border-top: ${border};
              margin-top: ${gap * 2}px;
              padding-top: ${gap * 2}px;
              text-align: center;
              font-size: ${footerPx}px;
              font-weight: ${weightFooter};
            }
            .terms {
              margin-top: ${gap * 2}px;
              text-align: right;
              white-space: pre-wrap;
              font-family: "Jameel Noori Nastaleeq", "Noto Nastaliq Urdu", serif;
              font-size: ${termsPx}px;
              font-weight: ${weightTerms};
              unicode-bidi: plaintext;
              direction: rtl;
              line-height: 1.65;
              word-break: break-word;
            }
            .cut-spacer { height: 8mm; }
            @media print {
              @page { size: auto; margin: 0 !important; }
              html, body, .receipt {
                width: 100% !important;
                max-width: 100% !important;
                height: auto !important;
                overflow: hidden !important;
              }
            }
          </style>
        </head>
        <body>
          <section class="receipt">
            <div class="center">
              ${logoUrl ? `<img class="logo" src="${this.escapeHtml(logoUrl)}" alt="${this.escapeHtml(brandTitle)}" />` : ''}
              <h1>${this.escapeHtml(brandTitle)}</h1>
              ${headerLines.map((line) => `<p>${this.escapeHtml(line)}</p>`).join('')}
            </div>
            <div class="meta">
              <div><span>Invoice</span><span class="meta-val">${this.escapeHtml(receipt.reference)}</span></div>
              <div><span>Date</span><span class="meta-val">${formatDateShort(receipt.saleDate)}</span></div>
              <div><span>Customer</span><span class="meta-val">${this.escapeHtml(receipt.customerName)}</span></div>
            </div>
            <table>
              <thead><tr><th>Item</th><th>Qty</th><th>Price</th>${showTotalDiscount ? '<th>Disc</th>' : ''}<th>Total</th></tr></thead>
              <tbody>${rows}</tbody>
            </table>
            <div class="totals">
              <div><span>Subtotal</span><strong>${this.formatReceiptAmount(receipt.subtotal)}</strong></div>
              ${discountTotalRow}
              <div class="grand"><span>Total</span><strong>${this.formatReceiptAmount(receipt.total)}</strong></div>
              <div><span>Paid</span><strong>${this.formatReceiptAmount(receipt.paidAmount)}</strong></div>
            </div>
            <div class="foot">
              ${footerTitle ? `<p><strong>${this.escapeHtml(footerTitle)}</strong></p>` : ''}
              ${footerLines.map((line) => `<p>${this.escapeHtml(line)}</p>`).join('')}
              ${termsText ? `<div class="terms" dir="rtl" lang="ur">${this.escapeHtml(termsText)}</div>` : ''}
            </div>
            <div class="cut-spacer" aria-hidden="true"></div>
          </section>
        </body>
      </html>
    `;
  }

  async syncOfflineWork(
    showToast = true,
    options?: { includeFailed?: boolean; refreshStock?: boolean },
  ): Promise<void> {
    const reachable = await this.offline.probeApiReachable();
    if (!reachable) {
      if (showToast) {
        this.toastr.error(
          this.offline.online() || navigator.onLine
            ? 'Pharmacy server is unreachable. Queued bills stay on this counter.'
            : 'POS sales will sync when internet is back.',
        );
      }
      return;
    }

    const result = await this.offline.syncQueuedWork({
      includeFailed: options?.includeFailed ?? true,
    });
    await this.refreshPendingStockDeltas();
    // Reload the catalog only when a sale reached the server or the cashier asked.
    if (result.syncedCount > 0 || options?.refreshStock || showToast) {
      this.refreshLocalStockAfterTransaction();
      this.refreshRegisterState();
    }
    if (result.unreachable) {
      if (showToast) {
        this.toastr.error(
          result.errors?.find((message) => Boolean(message)) ||
            'Pharmacy server is unreachable. Queued bills stay on this counter.',
        );
      }
      return;
    }
    if (result.syncedCount > 0) {
      this.loadRecentSales();
      this.loadCustomers();
      if (showToast) {
        this.toastr.success(`${result.syncedCount} offline item(s) synced. Stock updated.`);
      }
    } else if (result.failedCount > 0) {
      if (showToast) {
        const reason = result.errors?.find((message) => Boolean(message));
        this.toastr.error(
          `${result.failedCount} queued sale/return(s) failed to sync.${reason ? ` ${reason}` : ' Tap Sync to retry.'}`,
        );
      }
    } else if (showToast) {
      this.toastr.info('Stock refreshed from inventory.');
    }
  }

  private async loadCachedStores(userStoreId = ''): Promise<void> {
    this.stores = await this.offline.readCachedValue<Store[]>(
      this.storesCacheKey(),
      [],
    );
    if (!this.selectedStoreId) {
      this.selectedStoreId = userStoreId || this.stores[0]?._id || '';
    }
  }

  /** Offline / failed stores fetch: restore IndexedDB then reload catalog + register. */
  private async applyCachedStoresAndContinue(userStoreId = ''): Promise<void> {
    this.storesLoading = true;
    try {
      await this.loadCachedStores(userStoreId);
      if (this.selectedStoreId) {
        this.loadProducts();
        this.refreshRegisterState();
      }
    } finally {
      this.storesLoading = false;
    }
  }

  private async loadCachedProducts(
    storeId: string,
    error: unknown,
  ): Promise<void> {
    this.products = await this.offline.readCachedValue<ProductCatalogItem[]>(
      this.productsCacheKey(storeId),
      [],
    );
    this.rebuildPrescriptionBill();

    if (!this.offline.shouldQueue(error) && this.products.length === 0) {
      this.toastr.error(
        (error as { error?: { message?: string } })?.error?.message ||
          'Unable to load pharmacy store products.',
      );
    }
  }

  private async loadCachedPrescription(
    id: string,
    error: unknown,
  ): Promise<void> {
    this.prescription = await this.offline.readCachedValue<Prescription | null>(
      this.prescriptionCacheKey(id),
      null,
    );
    if (this.prescription) {
      this.syncConsultationFeeCollectDefault(this.prescription);
    }
    this.rebuildPrescriptionBill();

    if (!this.offline.shouldQueue(error) && !this.prescription) {
      this.toastr.error(
        (error as { error?: { message?: string } })?.error?.message ||
          'Unable to load prescription for billing.',
      );
    }
  }

  private async loadCachedRegisterState(storeId: string): Promise<void> {
    this.registerSession =
      await this.offline.readCachedValue<RegisterSession | null>(
        this.registerCacheKey(storeId),
        null,
      );
    this.registerOpened = this.registerSession?.status === 'open';
    this.registerClosed = this.registerSession?.status === 'closed';
    this.openRegisterModalOpen = !this.registerOpened;
    if (!this.registerSession && !this.offline.online()) {
      this.showPosMessage(
        'Open the register once while online. After that this PC can keep selling offline.',
        'warning',
      );
    }
    if (this.registerSession?.status === 'open') {
      this.openingAmount = Number(this.registerSession.openingAmount || 0);
    }
    this.loadRecentSales();
    this.focusInitialProductSearch();
  }

  private async loadCachedRecentSales(storeId: string): Promise<void> {
    const cached = await this.offline.readCachedValue<Sale[]>(
      this.recentSalesCacheKey(storeId),
      [],
    );
    await this.applyRecentSales(cached);
  }

  private async applyRecentSales(items: Sale[]): Promise<void> {
    this.recentSales = this.mergeSales([
      ...(await this.localQueuedSales()),
      ...items,
    ]);
  }

  private async completeSaleLocalFirst(
    payload: CreateSalePayload,
    options?: {
      shouldCollectFeeAfterSale?: boolean;
      dispenseSlipBase?: ReceiptPreviewData | null;
    },
  ): Promise<void> {
    const queued = await this.queueOfflineSale(payload);

    // Print immediately. The POS bill number stays the same after sync.
    this.saleInvoiceNo = queued.invoiceNo;
    this.openReceiptPrintWindow(queued.receipt);
    this.checkoutInFlight = false;
    this.showPosMessage(
      this.offline.online()
        ? `Sale saved: ${queued.invoiceNo}`
        : `Sale saved offline: ${queued.invoiceNo}`,
      'success',
    );

    const printFollowUpSlip = (feePaidAmount: number | null) => {
      if (!options?.dispenseSlipBase && !(feePaidAmount && feePaidAmount > 0)) {
        return;
      }
      const slip =
        feePaidAmount && feePaidAmount > 0
          ? this.buildDispenseSlipReceipt(null, {
              feeAmount: feePaidAmount,
              feePaid: true,
            })
          : options?.dispenseSlipBase;
      if (!slip) {
        return;
      }
      window.setTimeout(() => {
        this.openReceiptPrintWindow(slip, true);
      }, 1300);
    };

    if (options?.shouldCollectFeeAfterSale) {
      const collected = await this.collectLinkedAppointmentFee(false);
      printFollowUpSlip(collected);
    } else {
      printFollowUpSlip(null);
    }

    if (this.offline.online()) {
      void this.syncOfflineWork(false, { includeFailed: false });
    }
  }

  private async seedStoreBillSequence(storeId = this.currentStoreId()): Promise<void> {
    if (!storeId || !this.offline.online()) {
      return;
    }
    try {
      const result = await firstValueFrom(this.backend.getMaxCounterBillSeq(storeId));
      await this.offline.seedCounterBillSeq(storeId, Number(result?.maxSeq || 0));
    } catch {
      // Offline or slow net must not block the next bill number on this PC.
    }
  }

  private async queueOfflineSale(
    payload: CreateSalePayload,
  ): Promise<{ localId: string; invoiceNo: string; receipt: ReceiptPreviewData }> {
    // Do not set saleSaving — next bill must not wait on sync/enqueue.
    const localId = this.offline.buildLocalId('sale');
    const clientSaleId = payload.clientSaleId || this.offline.buildClientId();
    const idempotencyKey = this.offline.buildIdempotencyKey(clientSaleId);
    const counterBillNo = await this.offline.nextCounterBillNo(payload.storeId);
    payload = { ...payload, clientSaleId, counterBillNo };
    const invoiceNo = counterBillNo;
    const receipt = {
      ...this.buildReceiptFromCurrentCart(),
      reference: invoiceNo,
      note: this.prescription ? `Prescription ${this.prescription._id}.` : '',
    };
    const sale = this.buildLocalSale(localId, invoiceNo, payload, receipt);

    await this.offline.enqueueWork({
      id: localId,
      entity: 'sale',
      operation: 'create',
      localId,
      payload,
      idempotencyKey,
      meta: { sale, receipt, storeId: payload.storeId },
    });

    if (
      payload.settlementMode !== 'ENCOUNTER' &&
      Number(payload.paidAmount || 0) <= 0 &&
      payload.customerId
    ) {
      this.adjustLocalCustomerCredit(payload.customerId, Number(receipt.total || 0));
    }

    this.recentSales = this.mergeSales([sale, ...this.recentSales]);
    this.saleInvoiceNo = invoiceNo;
    this.billLines = [];
    this.unavailableMedicines = [];
    this.productSearch = '';
    this.searchResults = null;
    this.searchLoading = false;
    this.selectedProductIndex = 0;
    this.paidAmount = '0';
    this.cashReceivedAmount = '0';
    // Stock = catalog cache − pending outbox; keep IndexedDB warm for offline reopen.
    await this.refreshPendingStockDeltas();
    await this.persistProductsCache();
    return { localId, invoiceNo, receipt };
  }

  /** Void an unsynced local OFF bill (not a server sales return). */
  async voidLocalQueuedSale(localSaleId: string): Promise<boolean> {
    const entries = await this.offline.getQueuedWork('sale');
    const entry = entries.find(
      (item) => item.id === localSaleId || item.localId === localSaleId,
    );
    if (!entry) {
      const serverId = await this.offline.getSyncedRemoteId(localSaleId);
      this.toastr.error(
        serverId && serverId !== localSaleId
          ? 'This bill is already synced. Use Return Sale instead of cancel.'
          : 'Local sale not found in the sync queue.',
      );
      return false;
    }

    const queuedReturns = await this.offline.getQueuedWork('sales_return');
    const hasQueuedReturn = queuedReturns.some((salesReturn) => {
      const saleId = String(
        (salesReturn.payload as unknown as { saleId?: string })?.saleId || '',
      );
      const localSaleId = String(salesReturn.meta?.['localSaleId'] || '');
      return (
        saleId === entry.id ||
        saleId === entry.localId ||
        localSaleId === entry.id ||
        localSaleId === entry.localId
      );
    });
    if (hasQueuedReturn) {
      this.toastr.error('This bill already has a queued return. Sync or finish that return before cancelling the bill.');
      return false;
    }

    const voidPayload = entry.payload as unknown as CreateSalePayload;
    if (this.offline.online() || navigator.onLine) {
      try {
        const saved = await this.offline.findSavedSale(
          voidPayload.clientSaleId || entry.localId || entry.id,
        );
        if (saved?._id) {
          await this.offline.settleSavedQueuedSale(entry, saved, 'cancel');
          await this.offline.removeQueuedWork(entry.id);
          await this.refreshPendingStockDeltas();
          await this.persistProductsCache();
          this.recentSales = this.recentSales.filter(
            (sale) => sale._id !== entry.id && sale._id !== entry.localId,
          );
          this.showPosMessage(
            'Bill was already saved on the server. A return was queued so stock and payment stay correct.',
            'success',
          );
          if (this.offline.online()) {
            void this.syncOfflineWork(false);
          }
          return true;
        }
      } catch {
        this.toastr.error('Could not check whether this bill is already saved. It stays on this counter.');
        return false;
      }
    } else {
      await this.offline.queueSaleReconcile(entry);
    }
    const voidSale = entry.meta?.['sale'] as Sale | undefined;
    if (
      voidPayload.settlementMode !== 'ENCOUNTER' &&
      Number(voidPayload.paidAmount || 0) <= 0 &&
      voidPayload.customerId
    ) {
      this.adjustLocalCustomerCredit(
        voidPayload.customerId,
        -Number(voidSale?.total || 0),
      );
    }

    await this.offline.removeQueuedWork(entry.id);
    await this.refreshPendingStockDeltas();
    await this.persistProductsCache();
    this.recentSales = this.recentSales.filter(
      (sale) => sale._id !== entry.id && sale._id !== entry.localId,
    );
    this.showPosMessage('Bill cancelled. Stock restored on this counter.', 'success');
    return true;
  }

  async queueLocalSalesReturn(
    payload: CreateSalesReturnPayload,
    meta?: { storeId?: string; saleInvoiceNo?: string },
  ): Promise<void> {
    const localId = this.offline.buildLocalId('sales_return');
    const clientReturnId = payload.clientReturnId || this.offline.buildClientId();
    const idempotencyKey = this.offline.buildIdempotencyKey(clientReturnId);
    const localSaleId = String(payload.saleId || '');
    if (localSaleId.startsWith('local-') && (await this.offline.isSaleStillQueued(localSaleId))) {
      await this.applyPartialReturnToQueuedSale(localSaleId, payload);
      return;
    }
    const mappedSaleId = localSaleId.startsWith('local-')
      ? await this.offline.getSyncedRemoteId(localSaleId)
      : localSaleId;
    const saleForLots = await this.saleForReturnLots(localSaleId, mappedSaleId || localSaleId);
    const nextPayload = {
      ...payload,
      clientReturnId,
      saleId: mappedSaleId || localSaleId,
      items: (payload.items || []).map((item) => {
        const line =
          item.saleItemIndex != null
            ? saleForLots?.items?.[Number(item.saleItemIndex)]
            : undefined;
        return {
          ...item,
          lotId: optionalMongoId(item.lotId || line?.lotId),
          lotNumber: item.lotNumber || line?.lotNumber || undefined,
          expiryDate: item.expiryDate || line?.expiryDate || undefined,
        };
      }),
    };
    const lotByProduct = await this.lotIdsForSaleReturn(localSaleId, mappedSaleId || localSaleId);

    await this.offline.enqueueWork({
      id: localId,
      entity: 'sales_return',
      operation: 'create',
      localId,
      payload: nextPayload,
      idempotencyKey,
      meta: {
        storeId: meta?.storeId || this.currentStoreId(),
        saleInvoiceNo: meta?.saleInvoiceNo || '',
        localSaleId,
        lotByProduct,
      },
    });

    await this.refreshPendingStockDeltas();
    await this.persistProductsCache();
    this.showPosMessage('Return saved locally — will sync when online.', 'success');
    if (this.offline.online()) {
      void this.syncOfflineWork(false);
    }
  }

  /** Unsynced bill: return selected qty and keep the rest of the POS bill. */
  private async applyPartialReturnToQueuedSale(
    localSaleId: string,
    payload: CreateSalesReturnPayload,
  ): Promise<void> {
    const entry = (await this.offline.getQueuedWork('sale')).find(
      (item) => item.id === localSaleId || item.localId === localSaleId,
    );
    if (!entry) {
      this.toastr.error('Local sale not found in the sync queue.');
      return;
    }

    const salePayload = { ...(entry.payload as unknown as CreateSalePayload) };
    if (await this.offline.probeApiReachable()) {
      try {
        const saved = await this.offline.findSavedSale(
          salePayload.clientSaleId || entry.localId || entry.id,
        );
        if (saved?._id) {
          await this.offline.queueSavedSaleReturn(entry, saved, payload);
          await this.offline.removeQueuedWork(entry.id);
          await this.refreshPendingStockDeltas();
          await this.persistProductsCache();
          this.recentSales = this.recentSales.filter(
            (item) => item._id !== entry.id && item._id !== entry.localId,
          );
          this.showPosMessage(
            'Bill was already saved on the server. The return was queued against that sale.',
            'success',
          );
          void this.syncOfflineWork(false);
          return;
        }
      } catch {
        this.toastr.error('Could not check whether this bill is already saved. It stays on this counter.');
        return;
      }
    }
    const sale = {
      ...((entry.meta?.['sale'] as Sale | undefined) || this.saleFromQueuedWork(entry)),
    };
    const items = (sale.items || []).map((item) => ({ ...item }));
    let returnValue = 0;

    for (const request of payload.items || []) {
      const qty = Number(request.qty || 0);
      if (qty <= 0) {
        continue;
      }
      let index = matchSaleLineIndex(items, request);
      if (index == null) {
        index = items.findIndex(
          (line) =>
            String(line.productId) === String(request.productId) && Number(line.qty || 0) > 0,
        );
        if (index < 0) {
          index = null;
        }
      }
      if (index == null || !items[index]) {
        this.toastr.error('Return item does not exist on this bill.');
        return;
      }
      const line = items[index];
      const soldQty = Number(line.qty || 0);
      if (qty - soldQty > 0.000001) {
        this.toastr.error('Return quantity exceeds sold quantity.');
        return;
      }
      const lineTotal = this.roundMoney(
        Number(line.total || 0) > 0
          ? Number(line.total || 0)
          : Math.max(soldQty * Number(line.unitPrice || 0) - Number(line.discount || 0), 0),
      );
      const lineReturnValue =
        qty >= soldQty ? lineTotal : this.roundMoney((lineTotal * qty) / soldQty);
      returnValue = this.roundMoney(returnValue + lineReturnValue);
      const remainingQty = this.roundMoney(soldQty - qty);
      const remainingDiscount =
        soldQty > 0 ? this.roundMoney((Number(line.discount || 0) * remainingQty) / soldQty) : 0;
      items[index] = {
        ...line,
        qty: remainingQty,
        discount: remainingDiscount,
        total: this.roundMoney(Math.max(lineTotal - lineReturnValue, 0)),
      };
      if (salePayload.items[index]) {
        salePayload.items[index] = {
          ...salePayload.items[index],
          qty: remainingQty,
          discount: remainingDiscount,
        };
      }
    }

    const remainingItems = items.filter((item) => Number(item.qty || 0) > 0.000001);
    const remainingPayloadItems = (salePayload.items || []).filter(
      (item) => Number(item.qty || 0) > 0.000001,
    );
    const previousPaid = this.roundMoney(sale.paidAmount || salePayload.paidAmount || 0);
    const refundAmount = this.roundMoney(
      Math.min(Number(payload.refundAmount || returnValue), previousPaid, returnValue),
    );
    const unpaid = previousPaid <= 0;

    if (
      unpaid &&
      salePayload.settlementMode !== 'ENCOUNTER' &&
      salePayload.customerId
    ) {
      this.adjustLocalCustomerCredit(salePayload.customerId, -returnValue);
    }

    if (!remainingItems.length) {
      if (this.offline.online() || navigator.onLine) {
        try {
          const saved = await this.offline.findSavedSale(
            salePayload.clientSaleId || entry.localId || entry.id,
          );
          if (saved?._id) {
            await this.offline.settleSavedQueuedSale(entry, saved, 'cancel');
          }
        } catch {
          this.toastr.error('Could not check whether this bill is already saved. It stays on this counter.');
          return;
        }
      } else {
        await this.offline.queueSaleReconcile(entry);
      }
      await this.offline.removeQueuedWork(entry.id);
      await this.refreshPendingStockDeltas();
      await this.persistProductsCache();
      this.recentSales = this.recentSales.filter(
        (item) => item._id !== entry.id && item._id !== entry.localId,
      );
      this.showPosMessage('All medicines returned. Local bill closed and stock restored.', 'success');
      return;
    }

    const nextTotal = this.roundMoney(
      remainingItems.reduce((sum, item) => sum + Number(item.total || 0), 0),
    );
    const nextPaid = this.roundMoney(Math.max(previousPaid - refundAmount, 0));
    const nextSale: Sale = {
      ...sale,
      items: remainingItems,
      subtotal: String(nextTotal),
      total: String(nextTotal),
      paidAmount: String(Math.min(nextPaid, nextTotal)),
      paymentStatus:
        nextPaid >= nextTotal ? 'paid' : nextPaid > 0 ? 'partial' : 'unpaid',
      updatedAt: new Date().toISOString(),
    };
    await this.offline.replaceQueuedWork(entry.id, {
      payload: {
        ...salePayload,
        items: remainingPayloadItems,
        paidAmount: nextSale.paidAmount,
      },
      meta: {
        ...(entry.meta || {}),
        sale: nextSale,
      },
    });
    await this.refreshPendingStockDeltas();
    await this.persistProductsCache();
    this.recentSales = this.mergeSales([
      nextSale,
      ...this.recentSales.filter((item) => item._id !== nextSale._id),
    ]);
    this.showPosMessage('Return saved on this bill. Remaining medicines stay sold.', 'success');
  }

  private async saleForReturnLots(
    localSaleId: string,
    saleId: string,
  ): Promise<Sale | undefined> {
    const queued = (await this.offline.getQueuedWork('sale')).find(
      (entry) => entry.id === localSaleId || entry.localId === localSaleId || entry.id === saleId,
    );
    return (
      (queued?.meta?.['sale'] as Sale | undefined) ||
      this.recentSales.find((item) => item._id === localSaleId || item._id === saleId)
    );
  }

  private async lotIdsForSaleReturn(
    localSaleId: string,
    saleId: string,
  ): Promise<Record<string, string>> {
    const sale = await this.saleForReturnLots(localSaleId, saleId);
    const lotByProduct: Record<string, string> = {};
    for (const item of sale?.items || []) {
      const productId = String(item.productId || '');
      const lotId = String(item.lotId || '').trim();
      if (productId && lotId) {
        lotByProduct[productId] = lotId;
      }
    }
    return lotByProduct;
  }

  private buildLocalSale(
    localId: string,
    invoiceNo: string,
    payload: CreateSalePayload,
    receipt: ReceiptPreviewData,
  ): Sale {
    return {
      _id: localId,
      storeId: payload.storeId,
      customerId: payload.customerId || null,
      registerSessionId: payload.registerSessionId || null,
      invoiceNo,
      counterBillNo: payload.counterBillNo || invoiceNo,
      clientSaleId: payload.clientSaleId || null,
      saleDate: payload.saleDate,
      items: payload.items.map((item, index) => ({
        ...item,
        name: receipt.items[index]?.name || 'Product',
        sku: receipt.items[index]?.sku || '',
        total: receipt.items[index]?.total || 0,
      })),
      subtotal: String(receipt.subtotal),
      discount: String(receipt.discount),
      tax: '0',
      total: String(receipt.total),
      paidAmount: String(receipt.paidAmount),
      paymentStatus: receipt.paymentStatus as Sale['paymentStatus'],
      status: 'completed',
      note: payload.note || 'Offline pharmacy POS bill',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  }

  private async localQueuedSales(): Promise<Sale[]> {
    const storeId = this.currentStoreId();
    const entries = await this.offline.getQueuedWork('sale');
    return entries
      .filter(
        (entry) =>
          (entry.payload as unknown as CreateSalePayload).storeId === storeId,
      )
      .map((entry) => this.saleFromQueuedWork(entry));
  }

  private saleFromQueuedWork(entry: MooliQueuedWork): Sale {
    const metaSale = entry.meta?.['sale'] as Sale | undefined;
    if (metaSale) {
      return {
        ...metaSale,
        syncError: entry.status === 'failed' ? entry.error || 'Sync failed' : null,
      };
    }

    const payload = entry.payload as unknown as CreateSalePayload;
    const localId = entry.localId || entry.id;
    const invoiceNo = payload.counterBillNo || `OFF-${localId.slice(-6).toUpperCase()}`;

    const total = this.roundMoney(
      payload.items.reduce((sum, item) => {
        const qty = Number(item.qty || 0) || 0;
        const unitPrice = this.roundMoney(item.unitPrice || 0);
        const discount = this.roundMoney(item.discount || 0);
        const tax = this.roundMoney(item.tax || 0);
        return sum + Math.max(this.roundMoney(qty * unitPrice) - discount + tax, 0);
      }, 0),
    );
    const paidAmount = this.roundMoney(payload.paidAmount || 0);

    return {
      _id: localId,
      storeId: payload.storeId,
      customerId: payload.customerId || null,
      registerSessionId: payload.registerSessionId || null,
      invoiceNo,
      counterBillNo: payload.counterBillNo || invoiceNo,
      clientSaleId: payload.clientSaleId || null,
      saleDate: payload.saleDate,
      items: payload.items,
      subtotal: String(total),
      discount: '0',
      tax: '0',
      total: String(total),
      paidAmount: String(paidAmount),
      paymentStatus:
        paidAmount >= total ? 'paid' : paidAmount > 0 ? 'partial' : 'unpaid',
      status: 'completed',
      note: payload.note || 'Offline pharmacy POS bill',
      createdAt: entry.createdAt,
      updatedAt: entry.createdAt,
      syncError: entry.status === 'failed' ? entry.error || 'Sync failed' : null,
    };
  }

  private customersCacheKey(): string {
    return this.offline.cacheKey('pos-customers');
  }

  private async restoreCachedCustomers(): Promise<void> {
    const cached = await this.offline.readCachedValue<Customer[]>(this.customersCacheKey(), []);
    if (cached.length && !this.customers.length) {
      this.customers = cached;
    }
  }

  private loadCustomers(): void {
    if (!this.backend.hasPermission('customers.read')) {
      this.customers = [];
      return;
    }

    void this.restoreCachedCustomers();
    if (!this.offline.online()) {
      return;
    }

    this.backend.getAllCustomers({ isActive: true }).subscribe({
      next: (items) => {
        const selectedId = String(this.selectedCustomerId || '').trim();
        const list = (items || []).map((customer) => ({
          ...customer,
          _id: String(customer._id),
        }));
        if (selectedId && !list.some((customer) => customer._id === selectedId)) {
          const current = this.customers.find((customer) => String(customer._id) === selectedId);
          if (current) {
            list.unshift({ ...current, _id: selectedId });
          }
        }
        this.customers = list;
        void this.offline.cacheValue(this.customersCacheKey(), list);
        if (selectedId) {
          this.selectedCustomerId = selectedId;
          this.refreshSelectedCustomerCredit();
        }
        if (this.prescription) {
          this.ensureCustomerFromPrescription();
        }
      },
      error: () => {
        void this.restoreCachedCustomers();
      },
    });
  }

  private adjustLocalCustomerCredit(customerId: string | null | undefined, delta: number): void {
    const id = String(customerId || '').trim();
    if (!id || !delta) {
      return;
    }
    const customer = this.customers.find((item) => String(item._id) === id);
    if (!customer) {
      return;
    }
    const outstanding = Math.max(Number(customer.outstandingBalance || 0) + delta, 0);
    const limit = Number(customer.creditLimit || 0);
    customer.outstandingBalance = outstanding;
    customer.availableCredit = Math.max(limit - outstanding, 0);
    this.customers = [...this.customers];
    void this.offline.cacheValue(this.customersCacheKey(), this.customers);
  }

  get canCreateCustomer(): boolean {
    return this.backend.hasPermission('customers.create');
  }

  customerCreditBadge(customer: Customer): string {
    const limit = Number(customer.creditLimit || 0);
    if (limit <= 0) {
      return '';
    }
    const available =
      customer.availableCredit != null && customer.availableCredit !== ''
        ? Number(customer.availableCredit || 0)
        : Math.max(limit - Number(customer.outstandingBalance || 0), 0);
    return ` · Credit ${this.formatMoney(available)} / ${this.formatMoney(limit)}`;
  }

  openCreateCustomerModal(): void {
    if (!this.canCreateCustomer) {
      this.toastr.error('Missing permission: customers.create');
      return;
    }
    this.customerForm = { name: '', phone: '', city: '' };
    this.customerModalOpen = true;
  }

  closeCreateCustomerModal(): void {
    if (this.customerSaving) {
      return;
    }
    this.customerModalOpen = false;
  }

  saveNewCustomer(): void {
    const name = this.customerForm.name.trim();
    if (name.length < 2) {
      this.toastr.error('Enter customer name.');
      return;
    }

    this.customerSaving = true;
    this.backend
      .createCustomer({
        name,
        phone: this.customerForm.phone.trim() || undefined,
        city: this.customerForm.city.trim() || undefined,
        creditLimit: 0,
        openingBalance: 0,
        isActive: true,
        notes: 'Created from Pharmacy POS (credit not authorized until limit is set).',
      })
      .pipe(finalize(() => (this.customerSaving = false)))
      .subscribe({
        next: (response) => {
          const customer = response.data;
          if (customer?._id) {
            this.upsertCustomer(customer);
            this.selectedCustomerId = String(customer._id);
          }
          this.customerModalOpen = false;
          this.toastr.success('Customer created. Credit stays off until you set a credit limit.');
        },
        error: (err) => {
          this.toastr.error(err?.error?.message || 'Unable to create customer.');
        },
      });
  }

  /** Link/create a pharmacy customer from the prescription patient (creditLimit 0). */
  private ensureCustomerFromPrescription(): void {
    if (!this.prescription || this.prescriptionCustomerLinking) {
      return;
    }

    const name = this.patientName();
    if (!name || name === '-') {
      return;
    }

    const phone = String(this.prescription.patient?.phone || '').trim();
    const existing = this.findCustomerMatch(name, phone);
    if (existing) {
      this.selectedCustomerId = String(existing._id);
      return;
    }

    if (!this.canCreateCustomer) {
      return;
    }

    this.prescriptionCustomerLinking = true;
    this.backend
      .createCustomer({
        name,
        phone: phone || undefined,
        creditLimit: 0,
        openingBalance: 0,
        isActive: true,
        notes: `Auto-added from prescription ${this.prescription._id}. Credit not authorized.`,
      })
      .pipe(finalize(() => (this.prescriptionCustomerLinking = false)))
      .subscribe({
        next: (response) => {
          const customer = response.data;
          if (!customer?._id) {
            return;
          }
          this.upsertCustomer(customer);
          this.selectedCustomerId = String(customer._id);
        },
        error: () => undefined,
      });
  }

  private findCustomerMatch(name: string, phone: string): Customer | null {
    const normalizedPhone = phone.replace(/\D/g, '');
    if (normalizedPhone.length >= 7) {
      const byPhone = this.customers.find(
        (item) => String(item.phone || '').replace(/\D/g, '') === normalizedPhone,
      );
      if (byPhone) {
        return byPhone;
      }
    }

    const normalizedName = name.trim().toLowerCase();
    return (
      this.customers.find((item) => String(item.name || '').trim().toLowerCase() === normalizedName) ||
      null
    );
  }

  onSettlementModeChange(): void {
    this.selectedEncounterId = '';
    this.openEncounters = [];
    if (this.settlementMode === 'ENCOUNTER') {
      this.loadPatients();
      if (this.selectedPatientId) {
        this.onSettlementPatientChange();
      }
    }
  }

  onSettlementPatientChange(): void {
    this.selectedEncounterId = '';
    this.openEncounters = [];
    if (!this.selectedPatientId) {
      return;
    }
    this.encountersLoading = true;
    this.backend
      .getEncounters({ patientId: this.selectedPatientId, limit: 50 })
      .pipe(finalize(() => (this.encountersLoading = false)))
      .subscribe({
        next: (result) => {
          this.openEncounters = result.items.filter((encounter) =>
            ['open', 'admitted', 'ready_for_discharge'].includes(encounter.status),
          );
          if (this.openEncounters.length === 1) {
            this.selectedEncounterId = this.openEncounters[0]._id;
          } else if (!this.openEncounters.length) {
            this.toastr.warning(
              'No open encounter exists for this patient. Use Counter Sale or create/open the appropriate clinical encounter first.',
            );
          }
        },
        error: () => {
          this.openEncounters = [];
        },
      });
  }

  private loadPatients(): void {
    if (!this.backend.hasPermission('patients.read')) {
      return;
    }
    this.backend.getPatients({ limit: 100 }).subscribe({
      next: (result) => (this.patients = result.items),
      error: () => (this.patients = []),
    });
  }

  private resolveSaleCustomerName(sale: Sale): string {
    const customer = this.customers.find((item) => item._id === sale.customerId);
    return customer?.name || 'Walk-in';
  }

  private resolveSaleCustomerPhone(sale: Sale): string {
    const customer = this.customers.find((item) => item._id === sale.customerId);
    return String(customer?.phone || '').trim();
  }

  private mergeSales(items: Sale[]): Sale[] {
    const map = new Map<string, Sale>();
    items.forEach((item) => {
      if (item?._id) {
        map.set(item._id, item);
      }
    });
    return Array.from(map.values()).sort((first, second) =>
      String(second.createdAt || second.saleDate || '').localeCompare(
        String(first.createdAt || first.saleDate || ''),
      ),
    );
  }

  private storesCacheKey(): string {
    return this.offline.cacheKey('pos-stores');
  }

  private productsCacheKey(storeId: string): string {
    return this.offline.cacheKey('pos-products', storeId || 'store');
  }

  private prescriptionCacheKey(id: string): string {
    return this.offline.cacheKey('pos-prescription', id || 'prescription');
  }

  private registerCacheKey(storeId: string): string {
    return this.offline.cacheKey('pos-register', storeId || 'store');
  }

  private recentSalesCacheKey(storeId: string): string {
    return this.offline.cacheKey(
      'pos-recent-sales',
      storeId || 'store',
      this.registerSession?._id || 'register',
    );
  }

  private rebuildPrescriptionBill(): void {
    if (!this.prescription) {
      this.unavailableMedicines = [];
      this.refreshPaidAmount();
      return;
    }

    const lines: PharmacyBillLine[] = [];
    const unavailable: UnavailableMedicine[] = [];

    for (const medicine of this.prescription.medicines || []) {
      const dispense = prescriptionDispenseQty(medicine);
      const requestedQty = dispense.quantity;
      const product = this.findProductForMedicine(medicine.name);

      if (!product) {
        unavailable.push({
          medicineName: medicine.name,
          requestedQty,
          qtyBreakdown: dispense.breakdown,
          reason: 'Not available',
          patientMessage: `Tell the patient: ${medicine.name} is not available.`,
        });
        continue;
      }

      const availableQty = this.productAvailableQty(product);
      if (availableQty <= 0) {
        unavailable.push({
          medicineName: medicine.name,
          requestedQty,
          qtyBreakdown: dispense.breakdown,
          reason: 'Not available',
          patientMessage: `Tell the patient: ${medicine.name} is not available.`,
        });
        continue;
      }

      const billQty = Math.min(requestedQty, availableQty);
      const shortBy = Math.max(requestedQty - billQty, 0);
      lines.push({
        sourceMedicineName: medicine.name,
        product,
        requestedQty,
        billQty,
        availableQty,
        qtyBreakdown: dispense.breakdown,
        shortBy,
        unitPrice: this.productPrice(product),
        discount: 0,
        discountInput: 0,
        discountType:
          product.maxDiscountType === 'percentage' ? 'percentage' : 'amount',
      });

      if (shortBy > 0) {
        unavailable.push({
          medicineName: medicine.name,
          requestedQty: shortBy,
          qtyBreakdown: dispense.breakdown,
          reason: 'Not available',
          patientMessage: `Tell the patient: ${shortBy} of ${medicine.name} is not available.`,
        });
      }
    }

    this.billLines = lines;
    this.unavailableMedicines = unavailable;
    this.refreshPaidAmount();
  }

  private syncConsultationFeeCollectDefault(prescription: Prescription): void {
    const appt =
      prescription?.appointment && typeof prescription.appointment === 'object'
        ? prescription.appointment
        : null;
    if (!appt) {
      this.collectConsultationFee = false;
      return;
    }
    const unpaid = String(appt.paymentStatus || '').toLowerCase() !== 'paid';
    const net = Number(
      appt.netFee ??
        Math.max(Number(appt.consultationFee || 0) - Number(appt.discount || 0), 0),
    );
    if (!unpaid || !(net > 0)) {
      this.collectConsultationFee = false;
      return;
    }
    // Default on for pharmacy collection point; unpaid OPD fees stay optional at counter.
    this.collectConsultationFee =
      String(appt.feeCollectionPoint || '').toLowerCase() === 'pharmacy';
  }

  /** @returns collected fee amount, or null if not collected */
  private async collectLinkedAppointmentFee(
    printStandaloneFeeReceipt: boolean,
  ): Promise<number | null> {
    const appointmentId = String(this.linkedAppointment?._id || '').trim();
    if (!appointmentId || !this.consultationFeeDue || !this.collectConsultationFee) {
      return null;
    }

    const feeAmount = this.consultationFeeAmount;
    const method =
      this.paymentMethod === 'credit' ? 'cash' : this.paymentMethod || 'cash';

    if (!this.offline.online()) {
      await this.queueConsultationFee(appointmentId, method, feeAmount);
      return null;
    }

    this.consultationFeeCollecting = true;
    try {
      await firstValueFrom(
        this.backend.collectAppointmentFee(appointmentId, {
          method,
          collectedByChannel: 'pharmacy',
        }),
      );
      if (this.prescription?.appointment) {
        this.prescription = {
          ...this.prescription,
          appointment: {
            ...this.prescription.appointment,
            paymentStatus: 'paid',
            netFee: 0,
          },
        };
      }
      this.showPosMessage(
        `Consultation fee ${this.formatCurrency(feeAmount)} collected · Pharmacy Settlement updated.`,
        'success',
      );
      if (printStandaloneFeeReceipt) {
        this.openReceiptPrintWindow(
          this.buildDispenseSlipReceipt(null, {
            feeAmount,
            feePaid: true,
          }),
          true,
        );
      }
      this.refreshPaidAmount();
      return feeAmount;
    } catch (err: unknown) {
      if (this.offline.shouldQueue(err)) {
        await this.queueConsultationFee(appointmentId, method, feeAmount);
        return null;
      }
      const message =
        (err as { error?: { message?: string } })?.error?.message ||
        'Unable to collect consultation fee.';
      this.toastr.error(message);
      return null;
    } finally {
      this.consultationFeeCollecting = false;
    }
  }

  private async queueConsultationFee(
    appointmentId: string,
    method: string,
    feeAmount: number,
  ): Promise<void> {
    const existing = await this.offline.getQueuedWork('appointment_fee');
    const alreadyQueued = existing.some(
      (entry) =>
        String((entry.payload as { appointmentId?: string })?.appointmentId || entry.targetId || '') ===
        appointmentId,
    );
    if (alreadyQueued) {
      return;
    }
    const localId = this.offline.buildLocalId('appointment_fee');
    await this.offline.enqueueWork({
      id: localId,
      entity: 'appointment_fee',
      operation: 'create',
      localId,
      targetId: appointmentId,
      payload: {
        appointmentId,
        method,
        collectedByChannel: 'pharmacy',
        feeAmount,
      },
      idempotencyKey: this.offline.buildIdempotencyKey(`fee-${appointmentId}`),
    });
    this.showPosMessage(
      `Consultation fee ${this.formatCurrency(feeAmount)} is due and will collect when internet returns.`,
      'warning',
    );
  }

  private heldSalesCacheKey(storeId: string): string {
    return this.offline.cacheKey('pos-held-sales', storeId || 'store');
  }

  private isLocalHeldSale(id: string): boolean {
    return String(id || '').startsWith('local-held-');
  }

  private async readLocalHeldSales(storeId: string): Promise<HeldSale[]> {
    return this.offline.readCachedValue<HeldSale[]>(this.heldSalesCacheKey(storeId), []);
  }

  private async saveLocalHeldSale(payload: CreateHeldSalePayload): Promise<void> {
    const storeId = payload.storeId;
    const localId = `local-held-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const subtotal = this.roundMoney(
      payload.items.reduce((sum, item) => {
        const qty = Number(item.qty || 0) || 0;
        const unitPrice = this.roundMoney(item.unitPrice || 0);
        const discount = this.roundMoney(item.discount || 0);
        return sum + Math.max(this.roundMoney(qty * unitPrice) - discount, 0);
      }, 0),
    );
    const heldSale: HeldSale = {
      _id: localId,
      storeId,
      customerId: payload.customerId || null,
      holdNo: `HOLD-${localId.slice(-6).toUpperCase()}`,
      items: payload.items,
      subtotal: String(subtotal),
      discount: '0',
      tax: '0',
      total: String(subtotal),
      paidAmount: '0',
      note: payload.note || 'Held pharmacy POS bill',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const existing = await this.readLocalHeldSales(storeId);
    await this.offline.cacheValue(this.heldSalesCacheKey(storeId), [heldSale, ...existing]);
    this.heldSales = [heldSale, ...this.heldSales.filter((item) => item._id !== localId)];
    this.clearSale();
    this.saleSaving = false;
    this.showPosMessage(`Sale held on this PC: ${heldSale.holdNo}.`, 'success');
  }

  private async deleteLocalHeldSale(heldSaleId: string): Promise<void> {
    const storeId = this.currentStoreId();
    if (!storeId) {
      return;
    }
    const existing = await this.readLocalHeldSales(storeId);
    const next = existing.filter((item) => item._id !== heldSaleId);
    await this.offline.cacheValue(this.heldSalesCacheKey(storeId), next);
    this.heldSales = this.heldSales.filter((item) => item._id !== heldSaleId);
  }

  private buildDispenseSlipReceipt(
    sale?: Sale | null,
    options?: { feeAmount?: number; feePaid?: boolean },
  ): ReceiptPreviewData {
    const store = this.stores.find((item) => item._id === this.currentStoreId());
    const appt = this.linkedAppointment;
    const issued = (sale?.items || []).length
      ? (sale?.items || []).map((item) => ({
          name: item.name || 'Product',
          sku: item.sku || '',
          strength: '',
          qty: Number(item.qty || 0),
          discountLabel: '0',
          unitPrice: Number(item.unitPrice || 0),
          discount: Number(item.discount || 0),
          total: Number(item.total || 0),
        }))
      : this.billLines
          .filter((line) => line.billQty > 0)
          .map((line) => ({
            name: `${line.product.name} (issued)`,
            sku: line.product.sku || '',
            strength: this.productStrengthLabel(line.product),
            qty: Number(line.billQty || 0),
            discountLabel: '0',
            unitPrice: Number(line.unitPrice || 0),
            discount: Number(line.discount || 0),
            total: this.lineTotal(line),
          }));

    const unavailableItems = this.unavailableMedicines.map((item) => ({
      name: `${item.medicineName} — Not available`,
      sku: '',
      strength: '',
      qty: Number(item.requestedQty || 0),
      discountLabel: '0',
      unitPrice: 0,
      discount: 0,
      total: 0,
    }));

    const items = [...issued, ...unavailableItems];

    const explicitFee = options?.feeAmount;
    const feeAmount = this.roundMoney(
      explicitFee != null
        ? Number(explicitFee)
        : this.consultationFeeDue
          ? this.consultationFeeAmount
          : 0,
    );
    const feePaid = Boolean(options?.feePaid && feeAmount > 0);

    if (feeAmount > 0) {
      items.push({
        name: `Doctor consultation fee — ${this.consultationDoctorLabel}`,
        sku: appt?.appointmentNo || '',
        strength: feePaid
          ? `Paid at Pharmacy · Appt ${appt?.appointmentNo || '—'}`
          : `Due · Collect at Pharmacy · Appt ${appt?.appointmentNo || '—'}`,
        qty: 1,
        discountLabel: '0',
        unitPrice: feeAmount,
        discount: 0,
        total: feeAmount,
      });
    }

    const medicinesTotal = [...issued].reduce(
      (sum, item) => sum + Number(item.total || 0),
      0,
    );
    const subtotal = this.roundMoney(medicinesTotal + feeAmount);
    const medicinesPaid = Number(sale?.paidAmount || 0);
    const paidAmount = this.roundMoney(medicinesPaid + (feePaid ? feeAmount : 0));

    return {
      reference: feePaid && appt?.appointmentNo
        ? `INV-${appt.appointmentNo}`
        : sale?.invoiceNo
          ? `SLIP-${sale.invoiceNo}`
          : `RX-${this.prescription?._id || Date.now()}`,
      saleDate: new Date().toISOString(),
      companyName: this.companyProfile?.name || 'Hisaar360 Pharmacy',
      companyAddress: this.currentCompanyAddress(),
      companyPhone: this.companyProfile?.phone || '',
      companyEmail: this.companyProfile?.email || '',
      companyTaxNumber: this.companyProfile?.taxNumber || '',
      companyLogoUrl: this.companyProfile?.logoUrl || '',
      storeName: store?.name || this.selectedStoreLabel,
      storeAddress: [store?.address, store?.city].filter(Boolean).join(', '),
      storePhone: store?.phone || '',
      cashierName: this.cashierName,
      customerName: this.currentPosCustomerName(),
      customerPhone: this.prescription?.patient?.phone || '',
      paymentMethod: feePaid
        ? this.formatPaymentMethodLabel(
            this.paymentMethod === 'credit' ? 'cash' : this.paymentMethod || 'cash',
          )
        : sale
          ? 'Dispense slip'
          : feeAmount > 0
            ? 'Fee due / dispense slip'
            : 'Dispense slip',
      paymentStatus: feePaid || paidAmount >= subtotal ? 'paid' : sale?.paymentStatus || 'unpaid',
      items,
      subtotal,
      discount: 0,
      total: subtotal,
      paidAmount,
      cashReceivedAmount: paidAmount,
      changeDueAmount: 0,
      note: feeAmount > 0
        ? `Doctor consultation fee ${feePaid ? 'collected' : 'due'} at Pharmacy. Medicines listed as issued / not available.`
        : 'Issued vs not available medicines for this prescription.',
      receiptLetterhead: this.receiptLetterheadSnapshot(),
    };
  }

  private currentPosCustomerName(): string {
    const fromPrescription = this.patientName();
    if (fromPrescription && fromPrescription !== '-') {
      return fromPrescription;
    }
    const customer = this.customers.find(
      (item) => item._id === this.selectedCustomerId,
    );
    return customer?.name || 'Walk-in';
  }

  private findProductForMedicine(
    medicineName: string,
  ): ProductCatalogItem | null {
    const normalizedMedicine = this.normalizeText(medicineName);
    if (!normalizedMedicine) {
      return null;
    }

    const matches = this.products.filter((product) => {
      const productName = this.normalizeText(product.name);
      const haystack = this.productSearchText(product);

      return (
        haystack.includes(normalizedMedicine) ||
        normalizedMedicine.includes(productName)
      );
    });

    return (
      matches.sort(
        (a, b) => this.productAvailableQty(b) - this.productAvailableQty(a),
      )[0] || null
    );
  }

  productAvailableQty(product: ProductCatalogItem): number {
    const cached =
      Number(product.availableQuantity ?? product.stockQuantity ?? 0) || 0;
    const pending = this.pendingStockDeltas.get(String(product._id)) || 0;
    // pending deltas are already signed (− sales, + returns)
    return Math.max(0, cached + pending);
  }

  private async refreshPendingStockDeltas(): Promise<void> {
    const storeId = this.currentStoreId();
    if (!storeId) {
      this.pendingStockDeltas = new Map();
      this.pendingLotStockDeltas = new Map();
      return;
    }
    const deltas = await this.offline.pendingStockDeltas(storeId);
    this.pendingStockDeltas = deltas.products;
    this.pendingLotStockDeltas = deltas.lots;
  }

  private startStockRefreshPoll(): void {
    if (this.stockRefreshTimer) {
      clearInterval(this.stockRefreshTimer);
    }
    let pollCount = 0;
    this.stockRefreshTimer = setInterval(() => {
      if (!this.offline.online() || this.offline.syncing()) {
        return;
      }
      pollCount += 1;
      this.refreshLocalStockAfterTransaction();
      void this.refreshPendingStockDeltas();
      // Failed items are retried by the Sync button, and automatically about every 5 minutes.
      void this.syncOfflineWork(false, {
        includeFailed: pollCount % 7 === 0,
        refreshStock: false,
      });
    }, 45000);
  }

  private productCost(product: ProductCatalogItem): number {
    return Number(product.costPrice || 0) || 0;
  }

  private productPrice(product: ProductCatalogItem): number {
    return Number(product.sellingPrice || 0) || 0;
  }

  private lineDiscountType(index: number): ProductDiscountType {
    return this.billLines[index]?.product.maxDiscountType === 'percentage'
      ? 'percentage'
      : 'amount';
  }

  private lineMaxDiscountAmount(index: number): number {
    const line = this.billLines[index];
    const product = line?.product;
    if (!line || !product) {
      return 0;
    }

    const lineSubtotal = this.roundMoney(
      Number(line.billQty || 0) * Number(line.unitPrice || 0),
    );
    if (lineSubtotal <= 0) {
      return 0;
    }

    if (this.allowDiscountAnyMedicine()) {
      return lineSubtotal;
    }

    if (!product.discountEligible) {
      return 0;
    }

    const configuredValue = Number(product.maxDiscountValue || 0) || 0;
    if (configuredValue <= 0) {
      return 0;
    }

    if (product.maxDiscountType === 'percentage') {
      return this.roundMoney((lineSubtotal * configuredValue) / 100);
    }

    return Math.min(this.roundMoney(configuredValue), lineSubtotal);
  }

  private lineMaxDiscountPercent(index: number): number {
    const line = this.billLines[index];
    const lineSubtotal =
      Number(line?.billQty || 0) * Number(line?.unitPrice || 0);
    if (lineSubtotal <= 0) {
      return 0;
    }

    return Number(
      ((this.lineMaxDiscountAmount(index) / lineSubtotal) * 100).toFixed(2),
    );
  }

  private syncLineDiscount(line: PharmacyBillLine): void {
    const product = line.product;
    line.discountType =
      product.maxDiscountType === 'percentage' ? 'percentage' : 'amount';

    if (!this.allowDiscountAnyMedicine() && !product.discountEligible) {
      line.discount = 0;
      line.discountInput = 0;
      return;
    }

    const lineSubtotal = this.roundMoney(
      Number(line.billQty || 0) * Number(line.unitPrice || 0),
    );
    const requestedInput = this.normalizeDiscountInput(
      line.discountInput,
      line.discountType === 'percentage' ? 'percentage' : 'amount',
    );
    const lineIndex = this.billLines.indexOf(line);
    const maxAmount =
      lineIndex >= 0 ? this.lineMaxDiscountAmount(lineIndex) : 0;
    const maxPercent =
      lineIndex >= 0 ? this.lineMaxDiscountPercent(lineIndex) : 0;

    let nextInputValue = requestedInput;
    let nextDiscountAmount = 0;

    if (line.discountType === 'percentage') {
      nextInputValue = this.normalizeDiscountInput(
        Math.min(requestedInput, maxPercent),
        'percentage',
      );
      nextDiscountAmount = this.roundMoney((lineSubtotal * nextInputValue) / 100);
    } else {
      nextInputValue = this.normalizeDiscountInput(
        Math.min(requestedInput, maxAmount),
        'amount',
      );
      nextDiscountAmount = this.roundMoney(nextInputValue);
    }

    line.discountInput = nextInputValue;
    line.discount = Math.max(Math.min(nextDiscountAmount, lineSubtotal), 0);
  }

  private stepLineDiscount(index: number, step: number): void {
    const line = this.billLines[index];
    if (!line) {
      return;
    }

    const nextValue = this.normalizeDiscountInput(
      Math.max(
        0,
        Math.min(
          Number(line.discountInput || 0) + step,
          this.lineDiscountMaxValue(index),
        ),
      ),
      this.lineDiscountType(index),
    );

    line.discountInput = nextValue;
    this.syncLineDiscount(line);
    this.refreshPaidAmount();
  }

  private normalizeDiscountInput(
    value: number | string | null | undefined,
    kind: 'percentage' | 'amount',
  ): number {
    const numeric = Number(value || 0);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      return 0;
    }

    return kind === 'percentage'
      ? Math.round((numeric + Number.EPSILON) * 100) / 100
      : this.roundMoney(numeric);
  }

  private formatNumber(value: unknown): string {
    const amount = Number(value || 0);
    if (!Number.isFinite(amount)) {
      return '0';
    }

    return amount.toLocaleString('en-PK', {
      minimumFractionDigits: amount % 1 === 0 ? 0 : 2,
      maximumFractionDigits: 2,
    });
  }

  private receiptLineDiscountLabel(line: PharmacyBillLine): string {
    const amount = Number(line.discount || 0);
    if (amount <= 0) {
      return this.formatReceiptAmount(0);
    }

    if (line.discountType === 'percentage' && Number(line.discountInput || 0) > 0) {
      return `${this.formatReceiptAmount(amount)} (${this.formatNumber(line.discountInput)}%)`;
    }

    return this.formatReceiptAmount(amount);
  }

  private receiptDiscountCell(item: ReceiptPreviewLine): string {
    const amount = Number(item.discount || 0);
    if (amount <= 0) {
      return this.formatReceiptAmount(0);
    }

    const label = String(item.discountLabel || '').trim();
    if (label && label !== '-' && label.includes('%')) {
      const plainAmount = this.formatReceiptAmount(amount);
      const cleaned = label
        .replace(/^(Rs\.|PKR|AED|SAR|USD|EUR|GBP|INR)\s*/i, '')
        .replace(/^[$€£¥₺؋]\s*/, '');
      return cleaned.startsWith(plainAmount)
        ? cleaned
        : `${plainAmount} (${cleaned})`;
    }

    return this.formatReceiptAmount(amount);
  }

  private saleItemDiscountLabel(
    item: Sale['items'][number],
    index: number,
  ): string {
    const currentLine = this.billLines[index];
    if (currentLine?.product._id === item.productId) {
      return this.receiptLineDiscountLabel(currentLine);
    }

    return this.formatReceiptAmount(Number(item.discount || 0));
  }

  refreshPaidAmount(): void {
    this.billLines.forEach((line) => this.syncLineDiscount(line));

    this.syncingPaidAmount = true;
    try {
      if (this.paymentMethod === 'credit') {
        this.paidAmount = '0';
        this.cashReceivedAmount = '0';
        return;
      }

      // Cash/card/etc stay in sync with the medicine bill. Do not lock Paid from ngModel echo.
      this.paidAmountTouched = false;
      this.paidAmount = this.payableAmount;
      const cashTarget = this.amountToCollect.toFixed(2);

      if (this.paymentMethod === 'cash') {
        if (!this.cashReceivedTouched) {
          this.cashReceivedAmount = cashTarget;
        }
      } else {
        this.cashReceivedAmount = cashTarget;
        this.cashReceivedTouched = false;
      }
    } finally {
      this.syncingPaidAmount = false;
    }
  }

  private roundMoney(value: unknown): number {
    const numeric = Number(value || 0);
    if (!Number.isFinite(numeric)) {
      return 0;
    }
    return Math.round((numeric + Number.EPSILON) * 100) / 100;
  }

  private normalizeMoneyInput(
    value: string | number | null | undefined,
    maxValue: number,
  ): number {
    const numeric = Number(value || 0);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      return 0;
    }

    return Math.min(numeric, Math.max(maxValue, 0));
  }

  private todayValue(): string {
    return new Date().toISOString().slice(0, 10);
  }

  private showPosMessage(
    message: string,
    type: 'success' | 'warning' | 'danger' | 'info',
  ): void {
    if (type === 'success') {
      this.toastr.success(message);
      return;
    }

    if (type === 'danger') {
      this.toastr.error(message);
      return;
    }

    if (type === 'warning') {
      this.toastr.warning(message);
      return;
    }

    this.toastr.info(message);
  }

  private receiptPaymentMethodLabel(
    method: PharmacyPosPaymentMethod,
    paymentStatus: string,
  ): string {
    if (method === 'credit' || paymentStatus === 'unpaid') {
      return 'Credit';
    }

    if (paymentStatus === 'partial') {
      return `Partial ${this.formatPaymentMethodLabel(method)}`;
    }

    return this.formatPaymentMethodLabel(method);
  }

  private resolveSalePaymentLabel(sale: Sale): string {
    const total = Number(sale.total || 0) || 0;
    const paidAmount = Number(sale.paidAmount || 0) || 0;

    if (sale.paymentStatus === 'unpaid' || paidAmount <= 0) {
      return 'Credit';
    }

    if (sale.paymentStatus === 'partial' || paidAmount < total) {
      return 'Partial payment';
    }

    return 'Paid';
  }

  formatPaymentMethodLabel(value: string): string {
    const normalized = String(value || '')
      .replace(/[_-]+/g, ' ')
      .trim();

    if (!normalized) {
      return 'N/A';
    }

    return normalized
      .split(/\s+/)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(' ');
  }

  private currentStoreAddress(): string {
    const store = this.stores.find(
      (item) => item._id === this.currentStoreId(),
    );
    return [store?.address, store?.city].filter(Boolean).join(', ');
  }

  private currentCompanyAddress(): string {
    return [
      this.companyProfile?.address,
      this.companyProfile?.city,
      this.companyProfile?.country,
    ]
      .map((part) => String(part || '').trim())
      .filter(Boolean)
      .join(', ');
  }

  private readonly defaultReceiptTerms = [
    '۱۔ فریج آئٹم واپس نہیں ہوگی۔',
    '۲۔ کھلی ہوئی دوا واپس نہیں ہوگی۔',
    '۳۔ خریدی ہوئی دوا بل کے ساتھ ۷ دن کے اندر واپس کی جا سکتی ہے۔',
  ].join('\n');

  private readonly legacyDefaultReceiptTerms = [
    '1. No return or exchange on medicines.',
    '2. Keep your invoice for warranty claims.',
    '3. Prices are subject to change without notice.',
  ].join('\n');

  private resolveReceiptTermsText(value?: string | null): string {
    const trimmed = String(value || '').trim();
    if (!trimmed || trimmed === this.legacyDefaultReceiptTerms) {
      return this.defaultReceiptTerms;
    }
    return trimmed;
  }

  private receiptLetterheadSnapshot(): ReceiptLetterheadSettings {
    const settings =
      this.letterheadCache.read(this.companyProfile?._id) ||
      this.companyProfile?.receiptLetterhead;

    return {
      enabled: settings?.enabled !== false,
      showLogo: Boolean(settings?.showLogo),
      showTotalDiscount: settings?.showTotalDiscount !== false,
      logoUrl: settings?.logoUrl?.trim() || null,
      brandTitle: settings?.brandTitle?.trim() || null,
      brandSubtitle: settings?.brandSubtitle?.trim() || null,
      headerNote: settings?.headerNote?.trim() || null,
      contactLine: settings?.contactLine?.trim() || null,
      extraHeaderLines: this.uniqueReceiptLines(
        settings?.extraHeaderLines || [],
      ),
      footerTitle: settings?.footerTitle?.trim() || null,
      footerLines: this.uniqueReceiptLines(settings?.footerLines || []),
      termsText: this.resolveReceiptTermsText(settings?.termsText),
      paperWidthMm: Number(settings?.paperWidthMm) || 58,
      borderStyle: settings?.borderStyle || 'dashed',
      logoScale: Number(settings?.logoScale) || 1,
      fontSizeHeader: Number(settings?.fontSizeHeader) || 18,
      fontSizeBody: Number(settings?.fontSizeBody) || 11,
      fontSizeFooter: Number(settings?.fontSizeFooter) || 10,
      fontSizeMedicine: Number(settings?.fontSizeMedicine) || Number(settings?.fontSizeBody) || 11,
      fontSizeAmount: Number(settings?.fontSizeAmount) || (Number(settings?.fontSizeBody) || 11) + 2,
      fontSizeMeta: Number(settings?.fontSizeMeta) || Number(settings?.fontSizeBody) || 10,
      fontSizeTerms: Number(settings?.fontSizeTerms) || Number(settings?.fontSizeFooter) || 11,
      lineGap: Number.isFinite(Number(settings?.lineGap)) ? Number(settings?.lineGap) : 2,
      fontWeightMedicine: settings?.fontWeightMedicine === 'normal' ? 'normal' : 'bold',
      fontWeightAmount: settings?.fontWeightAmount === 'normal' ? 'normal' : 'bold',
      fontWeightHeader: settings?.fontWeightHeader === 'normal' ? 'normal' : 'bold',
      fontWeightBody: settings?.fontWeightBody === 'bold' ? 'bold' : 'normal',
      fontWeightFooter: settings?.fontWeightFooter === 'bold' ? 'bold' : 'normal',
      fontWeightMeta: settings?.fontWeightMeta === 'bold' ? 'bold' : 'normal',
      fontWeightTerms: settings?.fontWeightTerms === 'bold' ? 'bold' : 'normal',
    };
  }

  private activeReceiptLetterhead(
    receipt: ReceiptPreviewData | null | undefined,
  ): ReceiptLetterheadSettings | null {
    const letterhead = receipt?.receiptLetterhead;
    return letterhead?.enabled === false ? null : letterhead || null;
  }

  private uniqueReceiptLines(
    lines: Array<string | null | undefined>,
  ): string[] {
    return lines.reduce<string[]>((result, line) => {
      const normalized = String(line || '').trim();
      if (
        normalized &&
        !result.some((item) => this.sameReceiptText(item, normalized))
      ) {
        result.push(normalized);
      }
      return result;
    }, []);
  }

  private sameReceiptText(first: string, second: string): boolean {
    return (
      String(first || '')
        .trim()
        .toLowerCase() ===
      String(second || '')
        .trim()
        .toLowerCase()
    );
  }

  private isStoreHeaderLine(
    line: string,
    receipt: ReceiptPreviewData | null | undefined,
  ): boolean {
    const value = String(line || '').trim();
    if (!value) {
      return false;
    }
    if (this.sameReceiptText(value, receipt?.storeName || '')) {
      return true;
    }
    const compact = value.toLowerCase().replace(/[^a-z0-9]+/g, '');
    return compact.includes('pharmacystore');
  }

  private runShortcutAction(action: string): void {
    switch (action) {
      case 'focusSearch':
        this.focusProductSearch(true);
        return;
      case 'focusProducts':
        this.focusProductCard(this.selectedProductIndex || 0);
        return;
      case 'newSale':
        this.clearSale();
        this.focusProductSearch(true);
        return;
      case 'recentTransactions':
        this.openSaleHistory();
        return;
      case 'holdSale':
        this.saveHeldSale();
        return;
      case 'reports':
        this.openReports();
        return;
      case 'cashPayment':
        if (this.canCheckout) {
          this.checkoutWith('cash');
        } else {
          this.toastr.info(
            'Add bill items and open register before cash checkout.',
          );
        }
        return;
      case 'print':
        if (this.receiptPreviewOpen && this.receiptPreview) {
          this.printReceipt();
        } else {
          this.openCurrentBillPreview();
        }
        return;
      case 'preview':
        this.openCurrentBillPreview();
        return;
      case 'closeRegister':
        this.openCloseRegister();
        return;
      case 'shortcutInfo':
        this.openShortcutInfo();
        return;
    }
  }

  private handleKeyboardNavigation(event: KeyboardEvent): boolean {
    if (this.anyOverlayOpen()) {
      return false;
    }

    if (event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey) {
      if (event.key === '1') {
        event.preventDefault();
        this.focusProductSearch(true);
        return true;
      }
      if (event.key === '2') {
        event.preventDefault();
        this.focusProductCard(this.selectedProductIndex || 0);
        return true;
      }
      if (event.key === '3') {
        event.preventDefault();
        this.focusCartRow(this.selectedCartIndex);
        return true;
      }
      if (event.key === '4') {
        event.preventDefault();
        this.focusActionDockButton(this.selectedDockIndex);
        return true;
      }
    }

    if (this.isSearchInputTarget(event.target) || this.isSearchSuggestionTarget(event.target)) {
      switch (event.key) {
        case 'ArrowDown':
        case 'ArrowUp':
        case 'Enter':
        case ' ':
        case 'Escape':
          // Handled by search input / suggestion row so focus can land on a medicine.
          return false;
        case 'Tab':
          event.preventDefault();
          if (event.shiftKey) {
            const dockIndexes = this.availableActionDockIndexes();
            if (dockIndexes.length) {
              this.focusActionDockButton(dockIndexes.at(-1) || 0);
            }
          } else if (this.billLines.length) {
            this.focusCartRow(this.selectedCartIndex, true, 1);
          } else if (this.filteredProducts().length) {
            this.focusProductCard(0);
          } else {
            this.focusActionDockButton(this.selectedDockIndex);
          }
          return true;
        default:
          return false;
      }
    }

    if (this.handleEditableValueKeydown(event)) {
      return true;
    }

    if (this.handleCartValueStepKeydown(event)) {
      return true;
    }

    if (
      this.isEditableTarget(event.target) &&
      !this.isCartKeyboardTarget(event.target) &&
      !this.isDockEditableTarget(event.target)
    ) {
      return false;
    }

    switch (this.keyboardZone) {
      case 'products':
        return this.handleProductsZoneNavigation(event);
      case 'cart':
        return this.handleCartZoneNavigation(event);
      case 'actions':
        return this.handleActionsZoneNavigation(event);
      default:
        return false;
    }
  }

  private handleProductsZoneNavigation(event: KeyboardEvent): boolean {
    const products = this.filteredProducts();
    if (!products.length) {
      return false;
    }

    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        event.preventDefault();
        this.focusProductCard(this.selectedProductIndex + 1);
        return true;
      case 'ArrowLeft':
      case 'ArrowUp':
        event.preventDefault();
        if (this.selectedProductIndex > 0) {
          this.focusProductCard(this.selectedProductIndex - 1);
        } else {
          this.focusProductSearch(true);
        }
        return true;
      case 'Enter':
      case ' ':
        event.preventDefault();
        {
          const product = products[this.selectedProductIndex];
          if (product) {
            this.addProduct(product);
            this.focusProductCard(this.selectedProductIndex, false);
          }
        }
        return true;
      case 'Tab':
        event.preventDefault();
        if (event.shiftKey) {
          this.focusProductSearch(true);
        } else if (this.billLines.length) {
          this.focusCartRow(this.selectedCartIndex);
        } else {
          this.focusActionDockButton(this.selectedDockIndex);
        }
        return true;
      default:
        return false;
    }
  }

  private handleCartZoneNavigation(event: KeyboardEvent): boolean {
    const cartIndexes = this.availableCartIndexes();
    if (!cartIndexes.length) {
      return false;
    }

    const currentPosition = Math.max(
      cartIndexes.indexOf(this.selectedCartIndex),
      0,
    );
    switch (event.key) {
      case 'ArrowRight':
        event.preventDefault();
        this.moveCartEditableFocus(1, cartIndexes, currentPosition);
        return true;
      case 'ArrowLeft':
        event.preventDefault();
        this.moveCartEditableFocus(-1, cartIndexes, currentPosition);
        return true;
      case 'ArrowDown':
        // Qty/Price/Discount inputs: ↑↓ step values (handled earlier).
        if (this.isCartNumberInputTarget(event.target)) {
          return false;
        }
        event.preventDefault();
        if (currentPosition >= cartIndexes.length - 1) {
          this.focusCheckoutDock();
          return true;
        }
        this.focusCartRow(
          cartIndexes[Math.min(currentPosition + 1, cartIndexes.length - 1)],
          true,
          this.nearestEditableCellIndex(
            cartIndexes[Math.min(currentPosition + 1, cartIndexes.length - 1)],
            this.selectedCartCellIndex,
          ),
        );
        return true;
      case 'ArrowUp':
        if (this.isCartNumberInputTarget(event.target)) {
          return false;
        }
        event.preventDefault();
        if (currentPosition <= 0) {
          this.focusProductSearch(true);
          return true;
        }
        this.focusCartRow(
          cartIndexes[Math.max(currentPosition - 1, 0)],
          true,
          this.nearestEditableCellIndex(
            cartIndexes[Math.max(currentPosition - 1, 0)],
            this.selectedCartCellIndex,
          ),
        );
        return true;
      case '+':
      case '=':
        event.preventDefault();
        this.incrementLineQty(this.selectedCartIndex);
        this.focusCartRow(
          this.selectedCartIndex,
          false,
          this.selectedCartCellIndex,
        );
        return true;
      case '-':
        event.preventDefault();
        this.decrementLineQty(this.selectedCartIndex);
        this.focusCartRow(
          this.selectedCartIndex,
          false,
          this.selectedCartCellIndex,
        );
        return true;
      case 'Delete':
        event.preventDefault();
        {
          const nextIndex =
            cartIndexes[
              Math.min(currentPosition + 1, cartIndexes.length - 1)
            ] ?? cartIndexes[currentPosition - 1];
          this.removeLine(this.selectedCartIndex);
          window.setTimeout(() => {
            const available = this.availableCartIndexes();
            if (available.length) {
              this.focusCartRow(
                available.includes(nextIndex) ? nextIndex : available[0],
                true,
                this.cartQtyCellIndex(),
              );
            } else {
              this.focusProductSearch(true);
            }
          });
        }
        return true;
      case 'Enter':
        event.preventDefault();
        this.advanceCartFieldAfterEnter(this.selectedCartIndex);
        return true;
      case 'Tab':
        event.preventDefault();
        if (event.shiftKey) {
          this.moveCartEditableFocus(-1, cartIndexes, currentPosition);
        } else {
          this.moveCartEditableFocus(1, cartIndexes, currentPosition);
        }
        return true;
      default:
        return false;
    }
  }

  /** Qty / Price / Discount cell indexes (skips +/- and remove buttons). */
  private cartEditableCellIndexes(lineIndex: number): number[] {
    const cells = this.cartCellElements(lineIndex);
    const indexes: number[] = [];
    cells.forEach((element, cellIndex) => {
      if (element.tagName === 'INPUT') {
        indexes.push(cellIndex);
      }
    });
    return indexes.length ? indexes : [this.cartQtyCellIndex()];
  }

  private cartQtyCellIndex(): number {
    return 1;
  }

  private nearestEditableCellIndex(lineIndex: number, preferred: number): number {
    const editable = this.cartEditableCellIndexes(lineIndex);
    if (!editable.length) {
      return this.cartQtyCellIndex();
    }
    if (editable.includes(preferred)) {
      return preferred;
    }
    const next = editable.find((index) => index >= preferred);
    return next ?? editable[editable.length - 1];
  }

  private advanceCartFieldAfterEnter(lineIndex: number): void {
    const editable = this.cartEditableCellIndexes(lineIndex);
    if (!editable.length) {
      this.focusProductSearch(true, true);
      return;
    }

    const current = this.nearestEditableCellIndex(
      lineIndex,
      this.selectedCartCellIndex,
    );
    const position = editable.indexOf(current);
    if (position >= 0 && position < editable.length - 1) {
      this.focusCartCell(lineIndex, editable[position + 1]);
      return;
    }

    // Last field on the line → clear search box for the next medicine.
    this.focusProductSearch(true, true);
  }

  private moveCartEditableFocus(
    direction: 1 | -1,
    cartIndexes: number[],
    currentPosition: number,
  ): void {
    const editable = this.cartEditableCellIndexes(this.selectedCartIndex);
    const current = this.nearestEditableCellIndex(
      this.selectedCartIndex,
      this.selectedCartCellIndex,
    );
    const pos = editable.indexOf(current);
    const nextPos = pos + direction;

    if (nextPos >= 0 && nextPos < editable.length) {
      this.focusCartCell(this.selectedCartIndex, editable[nextPos]);
      return;
    }

    if (direction > 0) {
      if (currentPosition < cartIndexes.length - 1) {
        const nextLine = cartIndexes[currentPosition + 1];
        const nextEditable = this.cartEditableCellIndexes(nextLine);
        this.focusCartRow(nextLine, true, nextEditable[0] ?? this.cartQtyCellIndex());
      } else {
        // Last cart field via arrows → checkout dock (Confirm / Credit / payment).
        this.focusCheckoutDock();
      }
      return;
    }

    if (currentPosition > 0) {
      const prevIndex = cartIndexes[currentPosition - 1];
      const prevEditable = this.cartEditableCellIndexes(prevIndex);
      this.focusCartRow(
        prevIndex,
        true,
        prevEditable[prevEditable.length - 1] ?? this.cartQtyCellIndex(),
      );
    } else {
      this.focusProductSearch(true);
    }
  }

  private handleActionsZoneNavigation(event: KeyboardEvent): boolean {
    const dockIndexes = this.availableActionDockIndexes();
    if (!dockIndexes.length) {
      return false;
    }

    const currentPosition = Math.max(
      dockIndexes.indexOf(this.selectedDockIndex),
      0,
    );
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        event.preventDefault();
        this.focusActionDockButton(
          dockIndexes[Math.min(currentPosition + 1, dockIndexes.length - 1)],
        );
        return true;
      case 'ArrowLeft':
      case 'ArrowUp':
        event.preventDefault();
        if (currentPosition > 0) {
          this.focusActionDockButton(dockIndexes[currentPosition - 1]);
        } else {
          this.focusCartRow(this.selectedCartIndex);
        }
        return true;
      case 'Enter':
      case ' ':
        // Native <select> — let shared showPicker helper open the menu.
        if ((event.target as HTMLElement | null)?.tagName === 'SELECT') {
          return false;
        }
        event.preventDefault();
        this.triggerActiveActionDockButton();
        return true;
      case 'Tab':
        event.preventDefault();
        if (event.shiftKey) {
          if (currentPosition > 0) {
            this.focusActionDockButton(dockIndexes[currentPosition - 1]);
          } else {
            this.focusCartRow(this.selectedCartIndex);
          }
        } else if (currentPosition < dockIndexes.length - 1) {
          this.focusActionDockButton(dockIndexes[currentPosition + 1]);
        } else {
          this.focusProductSearch(true);
        }
        return true;
      default:
        return false;
    }
  }

  private focusElement(selector: string): void {
    const element = document.querySelector(selector) as HTMLElement | null;
    element?.focus();
  }

  private highlightedSearchProductId(): string {
    const item = this.searchSuggestions()[this.selectedProductIndex];
    return item?._id ? String(item._id) : '';
  }

  private restoreSearchHighlight(productId: string): void {
    const suggestions = this.searchSuggestions();
    if (!suggestions.length) {
      this.selectedProductIndex = 0;
      return;
    }
    const index = productId
      ? suggestions.findIndex((item) => String(item._id) === productId)
      : -1;
    this.selectedProductIndex = index >= 0 ? index : Math.min(this.selectedProductIndex, suggestions.length - 1);
    if (this.selectedProductIndex < 0) {
      this.selectedProductIndex = 0;
    }
  }

  private scrollActiveSearchSuggestionIntoView(): void {
    if (typeof document === 'undefined') {
      return;
    }
    window.setTimeout(() => {
      const item = this.searchSuggestionElement(this.selectedProductIndex);
      item?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
  }

  private searchSuggestionElement(index: number): HTMLElement | null {
    if (typeof document === 'undefined') {
      return null;
    }
    return document.querySelector(
      `.storepos-search-dropdown__item[data-search-suggest-index="${index}"]`,
    ) as HTMLElement | null;
  }

  private focusSearchSuggestion(index: number): void {
    const suggestions = this.searchSuggestions();
    if (!suggestions.length) {
      return;
    }
    this.keyboardZone = 'search';
    this.selectedProductIndex = Math.min(Math.max(index, 0), suggestions.length - 1);
    this.showSearchDropdown = true;
    window.setTimeout(() => {
      const item = this.searchSuggestionElement(this.selectedProductIndex);
      item?.focus();
      item?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
  }

  private focusProductSearch(selectText = false, clearQuery = false): void {
    this.keyboardZone = 'search';
    if (clearQuery) {
      this.productSearch = '';
      this.searchResults = null;
      this.showSearchDropdown = false;
      this.selectedProductIndex = 0;
    }
    this.clampKeyboardNavigationState();
    window.setTimeout(() => {
      const input = document.querySelector(
        '.storepos-search-box input[type="search"]',
      ) as HTMLInputElement | null;
      if (!input) {
        return;
      }
      input.focus();
      if (selectText || clearQuery) {
        input.select();
      }
    }, 0);
  }

  private schedulePrintSearchFocus(): void {
    this.pendingPrintSearchFocus = true;
    this.printSearchFocusAttempts = 0;
    this.flushPendingPrintSearchFocus();
  }

  private flushPendingPrintSearchFocus(): void {
    if (!this.pendingPrintSearchFocus) {
      return;
    }

    if (this.anyOverlayOpen()) {
      this.pendingPrintSearchFocus = false;
      this.printSearchFocusAttempts = 0;
      return;
    }

    const input = document.querySelector(
      '.storepos-search-box input[type="search"]',
    ) as HTMLInputElement | null;
    if (!input) {
      this.pendingPrintSearchFocus = false;
      this.printSearchFocusAttempts = 0;
      return;
    }

    this.printSearchFocusAttempts += 1;
    this.focusProductSearch();

    window.setTimeout(() => {
      if (document.activeElement === input) {
        this.pendingPrintSearchFocus = false;
        this.printSearchFocusAttempts = 0;
        return;
      }

      if (this.anyOverlayOpen()) {
        this.pendingPrintSearchFocus = false;
        this.printSearchFocusAttempts = 0;
        return;
      }

      if (this.printSearchFocusAttempts >= 8) {
        this.pendingPrintSearchFocus = false;
        this.printSearchFocusAttempts = 0;
        return;
      }

      if (!document.hidden) {
        this.flushPendingPrintSearchFocus();
      }
    }, 120);
  }

  private focusInitialProductSearch(): void {
    if (this.initialProductSearchFocused) {
      return;
    }

    if (this.openRegisterModalOpen && !this.registerOpened) {
      this.focusOverlayControl('[data-kb-opening-amount]', true);
      return;
    }

    this.initialProductSearchFocused = true;
    this.focusProductSearch();
  }

  private showReceiptPreview(receipt: ReceiptPreviewData): void {
    this.receiptPreview = receipt;
    this.receiptPreviewOpen = true;
    // Focus Close — not Print — so the Enter that confirmed the sale
    // does not immediately open a second browser print dialog.
    this.focusOverlayControl('[data-kb-receipt-close]');
  }

  private focusOverlayControl(
    selector: string,
    selectText = false,
    attempt = 0,
  ): void {
    window.setTimeout(
      () => {
        const element = document.querySelector(selector) as HTMLElement | null;
        if (!element) {
          if (attempt < 7) {
            this.focusOverlayControl(selector, selectText, attempt + 1);
          }
          return;
        }

        element.focus();
        if (selectText && element instanceof HTMLInputElement) {
          element.select();
        }
      },
      attempt === 0 ? 0 : 50,
    );
  }

  private restoreSearchFocusAfterOverlayClose(): void {
    window.setTimeout(() => {
      const overlay = this.activeOverlayModal();
      if (overlay) {
        this.overlayFocusableElements(overlay)[0]?.focus();
        return;
      }

      this.focusProductSearch(true);
    });
  }

  private focusProductCard(index: number, focus = true): void {
    const products = this.filteredProducts();
    if (!products.length) {
      this.focusProductSearch(true);
      return;
    }

    this.keyboardZone = 'products';
    this.selectedProductIndex = Math.min(
      Math.max(index, 0),
      products.length - 1,
    );
    const targetIndex = this.selectedProductIndex;
    this.clampKeyboardNavigationState();

    if (!focus) {
      return;
    }

    window.setTimeout(() => {
      const element = document.querySelector(
        `[data-kb-product-index="${targetIndex}"]`,
      ) as HTMLElement | null;
      element?.focus();
      element?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
  }

  private focusCartRow(
    index: number,
    focus = true,
    preferredCellIndex = 0,
  ): void {
    const cartIndexes = this.availableCartIndexes();
    if (!cartIndexes.length) {
      this.focusProductCard(this.selectedProductIndex || 0);
      return;
    }

    const resolvedIndex = cartIndexes.includes(index) ? index : cartIndexes[0];
    this.keyboardZone = 'cart';
    this.selectedCartIndex = resolvedIndex;
    this.selectedCartCellIndex = Math.min(
      Math.max(preferredCellIndex, 0),
      Math.max(this.cartCellElements(resolvedIndex).length - 1, 0),
    );

    if (!focus) {
      return;
    }

    window.setTimeout(() => {
      const element =
        this.cartCellElements(resolvedIndex)[this.selectedCartCellIndex] ||
        (document.querySelector(
          `[data-kb-cart-index="${resolvedIndex}"]`,
        ) as HTMLElement | null);
      element?.focus();
      element?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
  }

  private focusCartCell(index: number, cellIndex: number): void {
    const cells = this.cartCellElements(index);
    if (!cells.length) {
      this.focusCartRow(index);
      return;
    }

    this.keyboardZone = 'cart';
    this.selectedCartIndex = index;
    this.selectedCartCellIndex = Math.min(
      Math.max(cellIndex, 0),
      cells.length - 1,
    );

    window.setTimeout(() => {
      const element = this.cartCellElements(index)[this.selectedCartCellIndex];
      element?.focus();
      if (element instanceof HTMLInputElement) {
        element.select();
      }
      element?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
  }

  private focusActionDockButton(index: number, focus = true): void {
    const dockIndexes = this.availableActionDockIndexes();
    if (!dockIndexes.length) {
      return;
    }

    const resolvedIndex = dockIndexes.includes(index) ? index : dockIndexes[0];
    this.keyboardZone = 'actions';
    this.selectedDockIndex = resolvedIndex;

    if (!focus) {
      return;
    }

    window.setTimeout(() => {
      const element = this.resolveDockElement(resolvedIndex);
      element?.focus();
      element?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
  }

  /** Prefer Confirm Sale, else first enabled dock control (payment / Credit / …). */
  private focusCheckoutDock(): void {
    const dockIndexes = this.availableActionDockIndexes();
    if (!dockIndexes.length) {
      return;
    }
    if (dockIndexes.includes(3)) {
      this.focusActionDockButton(3);
      return;
    }
    if (dockIndexes.includes(4)) {
      this.focusActionDockButton(4);
      return;
    }
    this.focusActionDockButton(dockIndexes[0]);
  }

  private resolveDockElement(index: number): HTMLElement | null {
    if (index === 3) {
      const confirm = document.querySelector(
        '[data-kb-dock-action="confirm"]',
      ) as HTMLElement | null;
      if (confirm && !confirm.hasAttribute('disabled')) {
        return confirm;
      }
    }
    if (index === 4) {
      const credit = document.querySelector(
        '[data-kb-dock-action="credit"]',
      ) as HTMLElement | null;
      if (credit && !credit.hasAttribute('disabled')) {
        return credit;
      }
    }
    return document.querySelector(
      `[data-kb-dock-index="${index}"]`,
    ) as HTMLElement | null;
  }

  setKeyboardZone(zone: PosKeyboardZone, index?: number): void {
    this.keyboardZone = zone;
    if (zone === 'products' && typeof index === 'number') {
      this.selectedProductIndex = index;
    }
    if (zone === 'cart' && typeof index === 'number') {
      this.selectedCartIndex = index;
    }
    if (zone === 'actions' && typeof index === 'number') {
      this.selectedDockIndex = index;
    }
    this.clampKeyboardNavigationState();
  }

  setCartCellFocus(index: number, cellIndex: number): void {
    this.keyboardZone = 'cart';
    this.selectedCartIndex = index;
    this.selectedCartCellIndex = cellIndex;
    this.clampKeyboardNavigationState();
  }

  private availableCartIndexes(): number[] {
    return this.billLines.map((_, index) => index);
  }

  private availableActionDockIndexes(): number[] {
    return Array.from(
      document.querySelectorAll<HTMLElement>('[data-kb-dock-index]'),
    )
      .filter(
        (element) =>
          !element.hasAttribute('disabled') &&
          element.getAttribute('aria-disabled') !== 'true',
      )
      .map((element) => Number(element.dataset['kbDockIndex']))
      .filter((index) => Number.isFinite(index))
      .sort((first, second) => first - second);
  }

  private cartCellElements(index: number): HTMLElement[] {
    return Array.from(
      document.querySelectorAll<HTMLElement>(
        `[data-kb-cart-index="${index}"] [data-kb-cart-cell]`,
      ),
    ).filter((element) => !element.hasAttribute('disabled'));
  }

  private clampKeyboardNavigationState(): void {
    const products = this.filteredProducts();
    this.selectedProductIndex = products.length
      ? Math.min(Math.max(this.selectedProductIndex, 0), products.length - 1)
      : 0;

    const cartIndexes = this.availableCartIndexes();
    if (cartIndexes.length) {
      if (!cartIndexes.includes(this.selectedCartIndex)) {
        this.selectedCartIndex = cartIndexes[0];
      }
      const cellCount = this.cartCellElements(this.selectedCartIndex).length;
      this.selectedCartCellIndex = Math.min(
        Math.max(this.selectedCartCellIndex, 0),
        Math.max(cellCount - 1, 0),
      );
    } else {
      this.selectedCartIndex = 0;
      this.selectedCartCellIndex = 0;
      if (this.keyboardZone === 'cart') {
        this.keyboardZone = products.length ? 'products' : 'search';
      }
    }

    const dockIndexes = this.availableActionDockIndexes();
    if (dockIndexes.length && !dockIndexes.includes(this.selectedDockIndex)) {
      this.selectedDockIndex = dockIndexes[0];
    }
  }

  private triggerActiveActionDockButton(): void {
    const element = this.resolveDockElement(this.selectedDockIndex);
    element?.click();
  }

  private handleOverlayTab(event: KeyboardEvent): boolean {
    if (event.key !== 'Tab' || !this.anyOverlayOpen()) {
      return false;
    }

    const overlay = this.activeOverlayModal();
    if (!overlay) {
      return false;
    }

    const focusable = this.overlayFocusableElements(overlay);
    if (!focusable.length) {
      event.preventDefault();
      return true;
    }

    const currentIndex = focusable.indexOf(
      document.activeElement as HTMLElement,
    );
    if (currentIndex < 0) {
      event.preventDefault();
      focusable[event.shiftKey ? focusable.length - 1 : 0].focus();
      return true;
    }

    if (event.shiftKey && currentIndex === 0) {
      event.preventDefault();
      focusable[focusable.length - 1].focus();
      return true;
    }

    if (!event.shiftKey && currentIndex === focusable.length - 1) {
      event.preventDefault();
      focusable[0].focus();
      return true;
    }

    return false;
  }

  private activeOverlayModal(): HTMLElement | null {
    const overlays = Array.from(
      document.querySelectorAll<HTMLElement>(
        '.modern-modal-backdrop .modern-register-modal',
      ),
    ).filter((element) => element.getClientRects().length > 0);

    return overlays[overlays.length - 1] || null;
  }

  private overlayFocusableElements(overlay: HTMLElement): HTMLElement[] {
    return Array.from(
      overlay.querySelectorAll<HTMLElement>(
        'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ).filter(
      (element) =>
        element.getClientRects().length > 0 &&
        element.getAttribute('aria-hidden') !== 'true',
    );
  }

  private handleOverlayEnter(event: KeyboardEvent): boolean {
    if (
      event.key !== 'Enter' ||
      event.shiftKey ||
      event.ctrlKey ||
      event.altKey ||
      event.metaKey
    ) {
      return false;
    }

    if (!this.anyOverlayOpen()) {
      return false;
    }

    const target = event.target as HTMLElement | null;
    const tagName = target?.tagName.toLowerCase();
    if (
      target?.isContentEditable ||
      tagName === 'textarea' ||
      tagName === 'button' ||
      tagName === 'a' ||
      ((this.saleReturnOpen || this.openReturnOpen) &&
        (tagName === 'input' || tagName === 'select'))
    ) {
      return false;
    }

    event.preventDefault();

    if (this.receiptPreviewOpen && this.receiptPreview) {
      this.printReceipt();
      return true;
    }
    if (this.openReturnOpen) {
      return true;
    }
    if (this.saleReturnOpen) {
      this.submitSaleReturn();
      return true;
    }
    if (this.closeRegisterOpen) {
      void this.confirmCloseRegister();
      return true;
    }
    if (this.shortcutInfoOpen) {
      this.saveShortcutBindings();
      return true;
    }
    if (this.openRegisterModalOpen && !this.registerOpened) {
      this.openRegister();
      return true;
    }

    return false;
  }

  private anyOverlayOpen(): boolean {
    return (
      this.reportsOpen ||
      this.saleHistoryOpen ||
      this.saleReturnOpen ||
      this.openReturnOpen ||
      this.batchPickerOpen ||
      this.receiptPreviewOpen ||
      this.closeRegisterOpen ||
      this.shortcutInfoOpen ||
      (this.openRegisterModalOpen && !this.registerOpened)
    );
  }

  private isEditableTarget(target: EventTarget | null): boolean {
    const element = target as HTMLElement | null;
    if (!element) {
      return false;
    }

    const tagName = element.tagName.toLowerCase();
    return (
      element.isContentEditable ||
      tagName === 'textarea' ||
      tagName === 'select' ||
      (tagName === 'input' &&
        !['button', 'checkbox', 'radio', 'range', 'file', 'color'].includes(
          (element as HTMLInputElement).type,
        ))
    );
  }

  private isSearchInputTarget(target: EventTarget | null): boolean {
    const element = target as HTMLElement | null;
    return Boolean(
      element?.matches?.('.storepos-search-box input[type="search"]'),
    );
  }

  private isSearchSuggestionTarget(target: EventTarget | null): boolean {
    const element = target as HTMLElement | null;
    return Boolean(element?.closest?.('.storepos-search-dropdown__item'));
  }

  private isSearchSuggestionFocused(): boolean {
    if (typeof document === 'undefined') {
      return false;
    }
    return this.isSearchSuggestionTarget(document.activeElement);
  }

  private isCartKeyboardTarget(target: EventTarget | null): boolean {
    const element = target as HTMLElement | null;
    return Boolean(element?.closest?.('[data-kb-cart-index]'));
  }

  private handleCartValueStepKeydown(event: KeyboardEvent): boolean {
    // On Qty / Price / Discount inputs: ↑↓ change the value (not row focus).
    // ←→ still move between fields via cart-zone navigation.
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') {
      return false;
    }
    if (event.altKey || event.ctrlKey || event.metaKey) {
      return false;
    }
    if (
      !this.isCartNumberInputTarget(event.target) ||
      !this.isCartKeyboardTarget(event.target)
    ) {
      return false;
    }

    const cartIndex = this.resolveCartIndexFromTarget(event.target);
    if (cartIndex < 0) {
      return false;
    }

    const direction = event.key === 'ArrowUp' ? 1 : -1;
    const bigStep = event.shiftKey;

    if (this.isQtyInputTarget(event.target)) {
      event.preventDefault();
      const steps = bigStep ? 10 : 1;
      for (let i = 0; i < steps; i += 1) {
        if (direction > 0) {
          this.incrementLineQty(cartIndex);
        } else {
          this.decrementLineQty(cartIndex);
        }
      }
      this.focusCartCell(cartIndex, this.selectedCartCellIndex);
      return true;
    }

    if (this.isUnitPriceInputTarget(event.target)) {
      event.preventDefault();
      this.stepLineUnitPrice(cartIndex, direction * (bigStep ? 10 : 1));
      this.focusCartCell(cartIndex, this.selectedCartCellIndex);
      return true;
    }

    if (this.isDiscountInputTarget(event.target)) {
      event.preventDefault();
      this.stepLineDiscount(
        cartIndex,
        (direction > 0 ? 0.5 : -0.5) * (bigStep ? 10 : 1),
      );
      this.focusCartCell(cartIndex, this.selectedCartCellIndex);
      return true;
    }

    return false;
  }

  private handleEditableValueKeydown(event: KeyboardEvent): boolean {
    if (this.isSearchInputTarget(event.target)) {
      return false;
    }

    // Cart line fields: Enter advances Qty → Price → Discount → Search.
    if (
      event.key === 'Enter' &&
      this.isCartNumberInputTarget(event.target) &&
      this.isCartKeyboardTarget(event.target)
    ) {
      event.preventDefault();
      const lineIndex = this.resolveCartIndexFromTarget(event.target);
      if (lineIndex >= 0) {
        this.selectedCartIndex = lineIndex;
        this.selectedCartCellIndex = this.resolveCartCellIndexFromTarget(
          event.target,
        );
        this.advanceCartFieldAfterEnter(lineIndex);
      }
      return true;
    }

    // Dock payment fields: Enter moves toward Confirm Sale (then Credit).
    if (
      event.key === 'Enter' &&
      this.isDockEditableTarget(event.target) &&
      this.isNumberOrTextInputTarget(event.target)
    ) {
      event.preventDefault();
      const dockIndexes = this.availableActionDockIndexes();
      const current = Number(
        (event.target as HTMLElement).getAttribute('data-kb-dock-index') || -1,
      );
      const position = dockIndexes.indexOf(current);
      if (position >= 0 && position < dockIndexes.length - 1) {
        this.focusActionDockButton(dockIndexes[position + 1]);
      } else {
        this.focusCheckoutDock();
      }
      return true;
    }

    // Dock payment/select: plain arrows move between dock controls (not spin values).
    if (
      (event.key === 'ArrowLeft' ||
        event.key === 'ArrowRight' ||
        event.key === 'ArrowUp' ||
        event.key === 'ArrowDown') &&
      !event.shiftKey &&
      (this.isDockEditableTarget(event.target) ||
        (event.target as HTMLElement | null)?.closest?.('[data-kb-dock-index]'))
    ) {
      this.keyboardZone = 'actions';
      const current = Number(
        ((event.target as HTMLElement).closest('[data-kb-dock-index]') as HTMLElement | null)
          ?.getAttribute('data-kb-dock-index') || this.selectedDockIndex,
      );
      if (Number.isFinite(current) && current >= 0) {
        this.selectedDockIndex = current;
      }
      return this.handleActionsZoneNavigation(event);
    }

    if (
      (event.key === 'ArrowLeft' || event.key === 'ArrowRight') &&
      this.isCartNumberInputTarget(event.target) &&
      this.isCartKeyboardTarget(event.target)
    ) {
      // ←→ move Qty → Price → Discount. ↑↓ are handled by value stepping.
      return false;
    }

    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') {
      return false;
    }

    if (!this.isDockAmountInputTarget(event.target)) {
      return false;
    }

    event.preventDefault();
    const step = event.key === 'ArrowUp' ? 1 : -1;
    const input = event.target as HTMLInputElement;
    const dockIndex = Number(input.getAttribute('data-kb-dock-index') || -1);

    if (dockIndex === 1) {
      return true;
    }

    if (dockIndex === 2 && this.paymentMethod === 'cash') {
      const next = Math.max(0, Number(this.cashReceivedAmount || 0) + step);
      this.cashReceivedAmount = String(next);
      this.onCashReceivedAmountChange(this.cashReceivedAmount);
      return true;
    }

    return false;
  }

  private resolveCartCellIndexFromTarget(target: EventTarget | null): number {
    const element = target as HTMLElement | null;
    const row = element?.closest?.('[data-kb-cart-index]') as HTMLElement | null;
    if (!row || !element) {
      return this.selectedCartCellIndex;
    }
    const cells = Array.from(
      row.querySelectorAll<HTMLElement>('[data-kb-cart-cell]'),
    );
    const index = cells.indexOf(element);
    return index >= 0 ? index : this.selectedCartCellIndex;
  }

  private stepLineUnitPrice(index: number, direction: number): void {
    const line = this.billLines[index];
    if (!line) {
      return;
    }
    line.unitPrice = Math.max(0, Number(line.unitPrice || 0) + direction);
    this.onUnitPriceChange(line);
  }

  private selectFocusedInput(target: EventTarget | null | undefined): void {
    const element = target as HTMLInputElement | HTMLTextAreaElement | null;
    if (!element || typeof element.select !== 'function') {
      return;
    }
    if (element.tagName === 'INPUT' || element.tagName === 'TEXTAREA') {
      element.focus();
      element.select();
    }
  }

  private isNumberOrTextInputTarget(target: EventTarget | null): boolean {
    const element = target as HTMLElement | null;
    return Boolean(element?.matches?.('input:not([type="checkbox"]):not([type="radio"]), textarea'));
  }

  private isCartNumberInputTarget(target: EventTarget | null): boolean {
    return (
      this.isQtyInputTarget(target) ||
      this.isUnitPriceInputTarget(target) ||
      this.isDiscountInputTarget(target)
    );
  }

  private isUnitPriceInputTarget(target: EventTarget | null): boolean {
    const element = target as HTMLElement | null;
    return Boolean(element?.matches?.('input[aria-label="Line unit price"]'));
  }

  selectInputForEdit(target: EventTarget | null): void {
    this.selectFocusedInput(target);
  }

  private isDockEditableTarget(target: EventTarget | null): boolean {
    const element = target as HTMLElement | null;
    return Boolean(element?.closest?.('.dock-payment'));
  }

  private isDockAmountInputTarget(target: EventTarget | null): boolean {
    const element = target as HTMLElement | null;
    return Boolean(
      element?.matches?.(
        '.dock-payment input[type="number"][data-kb-dock-index="1"], .dock-payment input[type="number"][data-kb-dock-index="2"]',
      ),
    );
  }

  private resolveCartIndexFromTarget(target: EventTarget | null): number {
    const element = target as HTMLElement | null;
    const row = element?.closest?.(
      '[data-kb-cart-index]',
    ) as HTMLElement | null;
    if (!row) {
      return -1;
    }

    return Number(row.dataset['kbCartIndex'] ?? -1);
  }

  private isQtyInputTarget(target: EventTarget | null): boolean {
    const element = target as HTMLElement | null;
    return Boolean(element?.matches?.('input[aria-label="Line quantity"]'));
  }

  private isDiscountInputTarget(target: EventTarget | null): boolean {
    const element = target as HTMLElement | null;
    return Boolean(
      element?.matches?.('input[aria-label="Line discount value"]'),
    );
  }

  private eventShortcutCombo(event: KeyboardEvent): string {
    const segments: string[] = [];
    if (event.ctrlKey) segments.push('Ctrl');
    if (event.shiftKey) segments.push('Shift');
    if (event.altKey) segments.push('Alt');
    if (event.metaKey) segments.push('Meta');
    segments.push(this.normalizeShortcutKey(event.key));
    return segments.join('+');
  }

  private findShortcutAction(event: KeyboardEvent): string | undefined {
    const combo = this.eventShortcutCombo(event);
    return this.shortcutDefinitions.find(
      (definition) => this.shortcutBindings[definition.id] === combo,
    )?.id;
  }

  private defaultShortcutBindings(): Record<string, string> {
    return Object.fromEntries(
      this.shortcutDefinitions.map((definition) => [
        definition.id,
        this.normalizeShortcutCombo(definition.defaultCombo),
      ]),
    );
  }

  private loadShortcutBindings(): void {
    this.shortcutBindings = this.defaultShortcutBindings();

    try {
      const stored = JSON.parse(
        localStorage.getItem(this.shortcutBindingsStorageKey()) || 'null',
      ) as Record<string, unknown> | null;
      if (!stored) {
        return;
      }

      this.shortcutBindings = this.shortcutDefinitions.reduce<
        Record<string, string>
      >((bindings, definition) => {
        bindings[definition.id] = this.normalizeShortcutCombo(
          typeof stored[definition.id] === 'string'
            ? (stored[definition.id] as string)
            : definition.defaultCombo,
        );
        return bindings;
      }, {});
    } catch {
      this.shortcutBindings = this.defaultShortcutBindings();
      localStorage.removeItem(this.shortcutBindingsStorageKey());
    }
  }

  private findShortcutConflicts(bindings: Record<string, string>): string[] {
    const combos = new Map<string, string[]>();

    this.shortcutDefinitions.forEach((definition) => {
      const combo = bindings[definition.id];
      if (!combo) {
        return;
      }

      const labels = combos.get(combo) || [];
      labels.push(definition.label);
      combos.set(combo, labels);
    });

    return Array.from(combos.values())
      .filter((labels) => labels.length > 1)
      .flat();
  }

  private shortcutBindingsStorageKey(): string {
    return 'mooli-pharmacy-pos-shortcuts-v1';
  }

  private normalizeShortcutCombo(value: string): string {
    const raw = String(value || '')
      .trim()
      .replace(/\s+/g, '');
    if (!raw) {
      return '';
    }

    const segments = raw.split('+').filter(Boolean);
    const modifiers = new Set(
      segments.slice(0, -1).map((segment) => segment.toLowerCase()),
    );
    const key = (segments.at(-1) || '').toLowerCase();
    const ordered: string[] = [];

    if (modifiers.has('ctrl') || modifiers.has('control')) ordered.push('Ctrl');
    if (modifiers.has('shift')) ordered.push('Shift');
    if (modifiers.has('alt')) ordered.push('Alt');
    if (
      modifiers.has('meta') ||
      modifiers.has('cmd') ||
      modifiers.has('command')
    )
      ordered.push('Meta');

    ordered.push(this.normalizeShortcutKey(key));
    return ordered.filter(Boolean).join('+');
  }

  private normalizeShortcutKey(key: string): string {
    const normalized = String(key || '')
      .trim()
      .toLowerCase();
    if (!normalized) {
      return '';
    }

    const aliases: Record<string, string> = {
      esc: 'Escape',
      del: 'Delete',
      return: 'Enter',
      spacebar: 'Space',
      ' ': 'Space',
      slash: '/',
    };

    if (aliases[normalized]) {
      return aliases[normalized];
    }

    if (/^f\d{1,2}$/.test(normalized)) {
      return normalized.toUpperCase();
    }

    if (normalized.length === 1) {
      return normalized.toUpperCase();
    }

    return normalized.charAt(0).toUpperCase() + normalized.slice(1);
  }

  private escapeHtml(value: unknown): string {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  private productSearchText(product: ProductCatalogItem): string {
    return this.normalizeText(
      [
        product.name,
        product.sku,
        product.barcode,
        product.batchNumber,
        product.brand,
        product.salt,
        product.unit,
        product.strengthValue,
        product.strengthUnit,
      ].join(' '),
    );
  }

  private formatProductDate(value?: string | null): string {
    return formatDateShort(value || null);
  }

  private normalizeText(value: string): string {
    return String(value || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  private currentStoreId(): string {
    return (
      this.selectedStoreId ||
      this.getStoredUser()?.storeId ||
      this.stores[0]?._id ||
      ''
    );
  }

  private getStoredUser(): User | null {
    try {
      return JSON.parse(localStorage.getItem('user') || 'null') as User | null;
    } catch {
      return null;
    }
  }
}
