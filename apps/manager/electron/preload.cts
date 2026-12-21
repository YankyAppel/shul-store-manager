import { contextBridge, ipcRenderer } from 'electron';
import type {
  AuthState,
  EslStatus,
  ScaleReading,
  ScaleStatus,
  StoreApi,
  UpdateCheckResult,
} from '@shul-store/shared';

const api: StoreApi = {
  auth: {
    getState: () => ipcRenderer.invoke('auth:getState'),
    listAccounts: () => ipcRenderer.invoke('auth:listAccounts'),
    signIn: (staffId, pin) => ipcRenderer.invoke('auth:signIn', staffId, pin),
    signOut: () => ipcRenderer.invoke('auth:signOut'),
    touch: () => ipcRenderer.invoke('auth:touch'),
    elevate: (permission, pin) =>
      ipcRenderer.invoke('auth:elevate', permission, pin),
    createFirstOwner: (name, pin) =>
      ipcRenderer.invoke('auth:createFirstOwner', name, pin),
    subscribe: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, state: AuthState) =>
        listener(state);
      ipcRenderer.on('auth:state', handler);
      return () => ipcRenderer.removeListener('auth:state', handler);
    },
    subscribeLocked: (listener) => {
      const handler = () => listener();
      ipcRenderer.on('auth:locked', handler);
      return () => ipcRenderer.removeListener('auth:locked', handler);
    },
  },
  staff: {
    list: () => ipcRenderer.invoke('staff:list'),
    create: (input) => ipcRenderer.invoke('staff:create', input),
    update: (id, input) => ipcRenderer.invoke('staff:update', id, input),
    setPin: (id, pin) => ipcRenderer.invoke('staff:setPin', id, pin),
    setIdleLock: (minutes) => ipcRenderer.invoke('staff:setIdleLock', minutes),
  },
  app: {
    getVersion: () => ipcRenderer.invoke('app:getVersion'),
    openExternal: (url: string) => ipcRenderer.invoke('app:openExternal', url),
  },
  customerDisplay: {
    update: (view) => ipcRenderer.invoke('customerDisplay:update', view),
    subscribe: (listener) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        view: import('@shul-store/shared').CustomerDisplayView,
      ) => listener(view);
      ipcRenderer.on('customerDisplay:update', handler);
      return () =>
        ipcRenderer.removeListener('customerDisplay:update', handler);
    },
    listDisplays: () => ipcRenderer.invoke('customerDisplay:listDisplays'),
    context: () => ipcRenderer.invoke('customerDisplay:context'),
  },
  updates: {
    check: () => ipcRenderer.invoke('updates:check'),
    install: () => ipcRenderer.invoke('updates:install'),
    getState: () => ipcRenderer.invoke('updates:getState'),
    subscribe: (listener) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        state: UpdateCheckResult,
      ) => {
        listener(state);
      };
      ipcRenderer.on('updates:state', handler);
      return () => ipcRenderer.removeListener('updates:state', handler);
    },
  },
  kiosk: {
    getSettings: () => ipcRenderer.invoke('kiosk:getSettings'),
    pairCode: () => ipcRenderer.invoke('kiosk:pairCode'),
    revoke: (id) => ipcRenderer.invoke('kiosk:revoke', id),
    setServer: (enabled, port) =>
      ipcRenderer.invoke('kiosk:setServer', enabled, port),
    startDiscovery: () => ipcRenderer.invoke('kiosk:startDiscovery'),
    stopDiscovery: () => ipcRenderer.invoke('kiosk:stopDiscovery'),
  },
  payments: {
    initiateCharge: (input) =>
      ipcRenderer.invoke('payments:initiateCharge', input),
    getChargeStatus: (chargeReference) =>
      ipcRenderer.invoke('payments:getChargeStatus', chargeReference),
    getPendingTransactions: () =>
      ipcRenderer.invoke('payments:getPendingTransactions'),
    reconcileTransactions: () =>
      ipcRenderer.invoke('payments:reconcileTransactions'),
    listNeedsAttention: () => ipcRenderer.invoke('payments:listNeedsAttention'),
    resolveNeedsAttention: (chargeReference, action, note) =>
      ipcRenderer.invoke(
        'payments:resolveNeedsAttention',
        chargeReference,
        action,
        note,
      ),
  },

  categories: {
    list: (includeInactive) =>
      ipcRenderer.invoke('categories:list', includeInactive),
    create: (input) => ipcRenderer.invoke('categories:create', input),
    createInline: (input) =>
      ipcRenderer.invoke('categories:createInline', input),
    update: (id, input) => ipcRenderer.invoke('categories:update', id, input),
    setActive: (id, active) =>
      ipcRenderer.invoke('categories:setActive', id, active),
  },
  products: {
    list: (includeInactive) =>
      ipcRenderer.invoke('products:list', includeInactive),
    create: (input) => ipcRenderer.invoke('products:create', input),
    createDuringSale: (input, openingStock) =>
      ipcRenderer.invoke('products:createDuringSale', input, openingStock),
    update: (id, input) => ipcRenderer.invoke('products:update', id, input),
    setActive: (id, active) =>
      ipcRenderer.invoke('products:setActive', id, active),
    generateInternalBarcode: () =>
      ipcRenderer.invoke('products:generateBarcode'),
    ensurePlu: (id) => ipcRenderer.invoke('products:ensurePlu', id),
  },
  salePrices: {
    list: (productId) => ipcRenderer.invoke('salePrices:list', productId),
    create: (input) => ipcRenderer.invoke('salePrices:create', input),
    remove: (id) => ipcRenderer.invoke('salePrices:remove', id),
  },
  quickKeys: {
    list: () => ipcRenderer.invoke('quickKeys:list'),
    pin: (productId) => ipcRenderer.invoke('quickKeys:pin', productId),
    unpin: (productId) => ipcRenderer.invoke('quickKeys:unpin', productId),
  },
  suspendedSales: {
    park: (input) => ipcRenderer.invoke('suspendedSales:park', input),
    list: () => ipcRenderer.invoke('suspendedSales:list'),
    resume: (id) => ipcRenderer.invoke('suspendedSales:resume', id),
    discard: (id) => ipcRenderer.invoke('suspendedSales:discard', id),
  },
  stockCounts: {
    start: (notes) => ipcRenderer.invoke('stockCounts:start', notes),
    list: () => ipcRenderer.invoke('stockCounts:list'),
    get: (id) => ipcRenderer.invoke('stockCounts:get', id),
    recordLine: (countId, productId, countedUnits) =>
      ipcRenderer.invoke(
        'stockCounts:recordLine',
        countId,
        productId,
        countedUnits,
      ),
    finish: (id) => ipcRenderer.invoke('stockCounts:finish', id),
    apply: (id) => ipcRenderer.invoke('stockCounts:apply', id),
    cancel: (id) => ipcRenderer.invoke('stockCounts:cancel', id),
  },
  cashDrawer: {
    record: (input) => ipcRenderer.invoke('cashDrawer:record', input),
    list: (limit) => ipcRenderer.invoke('cashDrawer:list', limit),
  },
  inventory: {
    addMovement: (input) => ipcRenderer.invoke('inventory:addMovement', input),
    list: (productId) => ipcRenderer.invoke('inventory:list', productId),
  },
  vendors: {
    list: () => ipcRenderer.invoke('vendors:list'),
    get: (id) => ipcRenderer.invoke('vendors:get', id),
    create: (input) => ipcRenderer.invoke('vendors:create', input),
    update: (id, input) => ipcRenderer.invoke('vendors:update', id, input),
    findSimilar: (name, email) =>
      ipcRenderer.invoke('vendors:findSimilar', name, email),
    refreshCatalog: () => ipcRenderer.invoke('vendors:refreshCatalog'),
    catalogOffers: (barcodes) =>
      ipcRenderer.invoke('vendors:catalogOffers', barcodes),
    setProductVendors: (productId, links) =>
      ipcRenderer.invoke('vendors:setProductVendors', productId, links),
    buyingList: (vendorId) =>
      ipcRenderer.invoke('vendors:buyingList', vendorId),
    updateLine: (id, input) =>
      ipcRenderer.invoke('vendors:updateLine', id, input),
    addLine: (productId, vendorId, quantity) =>
      ipcRenderer.invoke('vendors:addLine', productId, vendorId, quantity),
  },
  purchaseOrders: {
    list: (vendorId) => ipcRenderer.invoke('purchaseOrders:list', vendorId),
    get: (id) => ipcRenderer.invoke('purchaseOrders:get', id),
    create: (input) => ipcRenderer.invoke('purchaseOrders:create', input),
    preview: (id) => ipcRenderer.invoke('purchaseOrders:preview', id),
    send: (id, via) => ipcRenderer.invoke('purchaseOrders:send', id, via),
    receive: (id, input) =>
      ipcRenderer.invoke('purchaseOrders:receive', id, input),
    cancel: (id) => ipcRenderer.invoke('purchaseOrders:cancel', id),
    retryEmail: (id) => ipcRenderer.invoke('purchaseOrders:retryEmail', id),
    subscribe: (listener) => {
      const handler = () => listener();
      ipcRenderer.on('purchaseOrders:changed', handler);
      return () =>
        ipcRenderer.removeListener('purchaseOrders:changed', handler);
    },
  },
  pickupOrders: {
    list: () => ipcRenderer.invoke('pickupOrders:list'),
    updateStatus: (id, status) =>
      ipcRenderer.invoke('pickupOrders:updateStatus', id, status),
  },
  ordering: {
    get: () => ipcRenderer.invoke('ordering:get'),
    save: (input) => ipcRenderer.invoke('ordering:save', input),
  },
  email: {
    status: () => ipcRenderer.invoke('email:status'),
    save: (config) => ipcRenderer.invoke('email:save', config),
    clear: () => ipcRenderer.invoke('email:clear'),
    test: (config, sendTo) => ipcRenderer.invoke('email:test', config, sendTo),
    connectGmail: (input) => ipcRenderer.invoke('email:connectGmail', input),
  },
  onboarding: {
    getProfile: () => ipcRenderer.invoke('onboarding:getProfile'),
    saveProfile: (input) => ipcRenderer.invoke('onboarding:saveProfile', input),
    skipProfile: () => ipcRenderer.invoke('onboarding:skipProfile'),
    requestIntegration: (request) =>
      ipcRenderer.invoke('onboarding:requestIntegration', request),
  },
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    update: (input) => ipcRenderer.invoke('settings:update', input),
    getDevice: () => ipcRenderer.invoke('settings:getDevice'),
    updateDevice: (input) => ipcRenderer.invoke('settings:updateDevice', input),
    dismissExplanation: (id) =>
      ipcRenderer.invoke('settings:dismissExplanation', id),
    setProcessorConfig: (input) =>
      ipcRenderer.invoke('settings:setProcessorConfig', input),
    getProcessorConfigStatus: () =>
      ipcRenderer.invoke('settings:getProcessorConfigStatus'),
    testProcessorConnection: (input) =>
      ipcRenderer.invoke('settings:testProcessorConnection', input),
    pairUsaepayDevice: (input) =>
      ipcRenderer.invoke('settings:pairUsaepayDevice', input),
    checkReader: () => ipcRenderer.invoke('settings:checkReader'),
    listPrinters: () => ipcRenderer.invoke('settings:listPrinters'),
  },
  checkout: {
    lookupBarcode: (value) =>
      ipcRenderer.invoke('checkout:lookupBarcode', value),
    complete: (input) => ipcRenderer.invoke('checkout:complete', input),
  },
  drawer: {
    open: () => ipcRenderer.invoke('drawer:open'),
  },
  scale: {
    getStatus: () => ipcRenderer.invoke('scale:getStatus'),
    readWeight: () => ipcRenderer.invoke('scale:readWeight'),
    start: () => ipcRenderer.invoke('scale:start'),
    stop: () => ipcRenderer.invoke('scale:stop'),
    subscribe: (listener) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        reading: ScaleReading,
      ) => listener(reading);
      ipcRenderer.on('scale:reading', handler);
      return () => ipcRenderer.removeListener('scale:reading', handler);
    },
    subscribeStatus: (listener) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        status: ScaleStatus,
      ) => listener(status);
      ipcRenderer.on('scale:status', handler);
      return () => ipcRenderer.removeListener('scale:status', handler);
    },
  },
  priceTags: {
    getStatus: () => ipcRenderer.invoke('esl:getStatus'),
    listTags: () => ipcRenderer.invoke('esl:listTags'),
    probe: () => ipcRenderer.invoke('esl:probe'),
    flashLed: (mac) => ipcRenderer.invoke('esl:flashLed', mac),
    listLinks: () => ipcRenderer.invoke('esl:listLinks'),
    getLink: (productId) => ipcRenderer.invoke('esl:getLink', productId),
    assign: (input) => ipcRenderer.invoke('esl:assign', input),
    unbind: (productId) => ipcRenderer.invoke('esl:unbind', productId),
    pushNow: (productId) => ipcRenderer.invoke('esl:pushNow', productId),
    subscribeStatus: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, status: EslStatus) =>
        listener(status);
      ipcRenderer.on('esl:status', handler);
      return () => ipcRenderer.removeListener('esl:status', handler);
    },
  },
  sales: {
    list: () => ipcRenderer.invoke('sales:list'),
    get: (id) => ipcRenderer.invoke('sales:get', id),
    receipt: (id) => ipcRenderer.invoke('sales:receipt', id),
    print: (id) => ipcRenderer.invoke('sales:print', id),
    lookupReceiptBarcode: (value) =>
      ipcRenderer.invoke('sales:lookupReceiptBarcode', value),
  },
  refunds: {
    refundable: (saleId) => ipcRenderer.invoke('refunds:refundable', saleId),
    record: (input) => ipcRenderer.invoke('refunds:record', input),
    list: (saleId) => ipcRenderer.invoke('refunds:list', saleId),
    print: (refundId) => ipcRenderer.invoke('refunds:print', refundId),
    listAttention: () => ipcRenderer.invoke('refunds:listAttention'),
    resolveAttention: (operationId) =>
      ipcRenderer.invoke('refunds:resolveAttention', operationId),
  },
  labels: {
    render: (input) => ipcRenderer.invoke('labels:render', input),
    print: (input) => ipcRenderer.invoke('labels:print', input),
  },
  customers: {
    list: (includeInactive) =>
      ipcRenderer.invoke('customers:list', includeInactive),
    get: (id) => ipcRenderer.invoke('customers:get', id),
    search: (query, includeInactive) =>
      ipcRenderer.invoke('customers:search', query, includeInactive),
    create: (input) => ipcRenderer.invoke('customers:create', input),
    update: (id, input) => ipcRenderer.invoke('customers:update', id, input),
    setActive: (id, active) =>
      ipcRenderer.invoke('customers:setActive', id, active),
    setBlocked: (id, blocked) =>
      ipcRenderer.invoke('customers:setBlocked', id, blocked),
    generateAccountNumber: () =>
      ipcRenderer.invoke('customers:generateAccountNumber'),
    generateBarcode: () => ipcRenderer.invoke('customers:generateBarcode'),
    lookupBarcode: (barcodeOrAccount) =>
      ipcRenderer.invoke('customers:lookupBarcode', barcodeOrAccount),
    getLedger: (customerId) =>
      ipcRenderer.invoke('customers:getLedger', customerId),
    getStatement: (customerId, options) =>
      ipcRenderer.invoke('customers:getStatement', customerId, options),
    printStatement: (statementData) =>
      ipcRenderer.invoke('customers:printStatement', statementData),
    loyaltyMovements: (customerId) =>
      ipcRenderer.invoke('customers:loyaltyMovements', customerId),
    adjustLoyalty: (customerId, input) =>
      ipcRenderer.invoke('customers:adjustLoyalty', customerId, input),
  },
  giftCards: {
    list: () => ipcRenderer.invoke('giftCards:list'),
    lookupByCode: (code) => ipcRenderer.invoke('giftCards:lookupByCode', code),
    movements: (giftCardId) =>
      ipcRenderer.invoke('giftCards:movements', giftCardId),
    create: (input) => ipcRenderer.invoke('giftCards:create', input),
    load: (id, input) => ipcRenderer.invoke('giftCards:load', id, input),
    adjust: (id, input) => ipcRenderer.invoke('giftCards:adjust', id, input),
    setActive: (id, active) =>
      ipcRenderer.invoke('giftCards:setActive', id, active),
  },
  accountPayments: {
    record: (input) => ipcRenderer.invoke('accountPayments:record', input),
    list: (customerId) =>
      ipcRenderer.invoke('accountPayments:list', customerId),
    get: (id) => ipcRenderer.invoke('accountPayments:get', id),
    receipt: (id) => ipcRenderer.invoke('accountPayments:receipt', id),
    print: (id) => ipcRenderer.invoke('accountPayments:print', id),
  },
  images: {
    choose: () => ipcRenderer.invoke('images:choose'),
    fetchRemote: (url) => ipcRenderer.invoke('images:fetchRemote', url),
    discard: (id) => ipcRenderer.invoke('images:discard', id),
  },
  sync: {
    getConfig: () => ipcRenderer.invoke('sync:getConfig'),
    getStatus: () => ipcRenderer.invoke('sync:getStatus'),
    saveConfig: (input) => ipcRenderer.invoke('sync:saveConfig', input),
    setEnabled: (enabled) => ipcRenderer.invoke('sync:setEnabled', enabled),
    testConnection: (input) => ipcRenderer.invoke('sync:testConnection', input),
    syncNow: () => ipcRenderer.invoke('sync:syncNow'),
    restore: (input) => ipcRenderer.invoke('sync:restore', input),
    isRestoreAvailable: () => ipcRenderer.invoke('sync:isRestoreAvailable'),
  },
  cloudAccount: {
    getState: () => ipcRenderer.invoke('cloudAccount:getState'),
    shouldShowOnboarding: () =>
      ipcRenderer.invoke('cloudAccount:shouldShowOnboarding'),
    lookupEmail: (email) =>
      ipcRenderer.invoke('cloudAccount:lookupEmail', email),
    googleSignInAvailable: () =>
      ipcRenderer.invoke('cloudAccount:googleSignInAvailable'),
    signInWithGoogle: (email) =>
      ipcRenderer.invoke('cloudAccount:signInWithGoogle', email),
    setPassword: (password) =>
      ipcRenderer.invoke('cloudAccount:setPassword', password),
    signIn: (email, password) =>
      ipcRenderer.invoke('cloudAccount:signIn', email, password),
    signUp: (email, password) =>
      ipcRenderer.invoke('cloudAccount:signUp', email, password),
    signOut: () => ipcRenderer.invoke('cloudAccount:signOut'),
    refresh: () => ipcRenderer.invoke('cloudAccount:refresh'),
    checkout: () => ipcRenderer.invoke('cloudAccount:checkout'),
    portal: () => ipcRenderer.invoke('cloudAccount:portal'),
    listPlans: () => ipcRenderer.invoke('cloudAccount:listPlans'),
    embeddedCheckout: (planId) =>
      ipcRenderer.invoke('cloudAccount:embeddedCheckout', planId),
    lookupBarcodeSuggestion: (barcode) =>
      ipcRenderer.invoke('cloudAccount:lookupBarcodeSuggestion', barcode),
    shareBarcodeSuggestion: (barcode, name) =>
      ipcRenderer.invoke('cloudAccount:shareBarcodeSuggestion', barcode, name),
    subscribe: (listener) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        state: import('@shul-store/shared').CloudAccountState,
      ) => listener(state);
      ipcRenderer.on('cloudAccount:state', handler);
      return () => ipcRenderer.removeListener('cloudAccount:state', handler);
    },
  },
  backups: {
    list: () => ipcRenderer.invoke('backups:list'),
    create: () => ipcRenderer.invoke('backups:create'),
    getLastRestoreResult: () =>
      ipcRenderer.invoke('backups:getLastRestoreResult'),
    revealFolder: () => ipcRenderer.invoke('backups:revealFolder'),
    restore: (filename, confirmation) =>
      ipcRenderer.invoke('backups:restore', filename, confirmation),
  },
  reports: {
    expiringStock: (withinDays) =>
      ipcRenderer.invoke('reports:expiringStock', withinDays),
    daily: (businessDate, openingFloatCents) =>
      ipcRenderer.invoke('reports:daily', {
        businessDate,
        openingFloatCents,
      }),
    close: (businessDate, openingFloatCents, countedCashCents, notes) =>
      ipcRenderer.invoke('reports:close', {
        businessDate,
        openingFloatCents,
        countedCashCents,
        notes,
      }),
    listCloses: (limit) => ipcRenderer.invoke('reports:listCloses', limit),
    margins: () => ipcRenderer.invoke('reports:margins'),
    print: (businessDate, report) =>
      ipcRenderer.invoke('reports:print', { businessDate, report }),
    exportCsv: (input) => ipcRenderer.invoke('reports:exportCsv', input),
  },
};

contextBridge.exposeInMainWorld('storeApi', api);
