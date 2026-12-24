// -----------------------------------------------------------------------------
// 投影片編輯器主協調器
// 管理 deck 狀態、Reveal/Fabric/widget 的同步、編輯歷史、TTS、排序與匯入匯出；所有可持久化變更最後都由 saveDeck 收斂。
// -----------------------------------------------------------------------------
(function () {
  const structureStyleDefaults = window.AlgoStructureRenderer.getStyleDefaults;
  const STORAGE_KEY = 'asm_reveal_fabric_deck_v5';
  const OLD_STORAGE_KEY = 'asm_reveal_fabric_deck_v4';
  const TOKEN_KEY = 'algo_jwt_token';
  const urlParams = new URLSearchParams(window.location.search);
  const sampleId = urlParams.get('sample');
  const deckUid = sampleId ? null : urlParams.get('deck');
  let pendingWorkspaceImport = urlParams.get('importFile');
  const shareToken = sampleId ? 'sample:' + sampleId : urlParams.get('share');
  const chromeHomeLink = document.getElementById('chromeHomeLink');
  if (sampleId && chromeHomeLink) {
    chromeHomeLink.href = '/?examples=1';
    chromeHomeLink.title = '返回範例投影片';
    chromeHomeLink.setAttribute('aria-label', chromeHomeLink.title);
  }
  const SLIDE_W = 1280;
  const SLIDE_H = 720;
  const FABRIC_BLEED = 180;
  const SNAP_THRESHOLD = 8;
  const EDIT_SLIDE_BASE_SCALE = 0.88;
  const SLIDE_ZOOM_MIN = 0.5;
  const SLIDE_ZOOM_MAX = 2;
  const SLIDE_ZOOM_STEP = 0.1;
  const DEFAULT_FONT_FAMILY = 'Arial';
  const DEFAULT_STRUCTURE_FRAME_BACKGROUND = structureStyleDefaults().outerframe;
  const fabricCanvases = new Map();
  const slidePositions = new Map();
  const MAX_HISTORY = 80;
  const TEXT_EDIT_SAVE_DELAY = 300;
  const CODE_SCROLLBAR_HIT_GUTTER = 5;
  const FABRIC_LAYER_INDEX = 1000;
  const WIDGET_LAYER_BELOW_BASE = 100;
  const WIDGET_LAYER_ABOVE_BASE = 2000;
  const STACK_LAYER_BASE = 100;
  const STACK_LAYER_STEP = 10;
  const FABRIC_CUSTOM_PROPS = [
    'transitionId', 'fragmentEnabled', 'fragmentStyle', 'fragmentIndex', 'fragmentProxyId', 'cornerRadius', 'layerIndex',
    'styles', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'underline', 'linethrough', 'fill', 'textBackgroundColor',
    'asmInlineScripts', 'asmInlineScriptBaseStyles', 'asmGraphemeVersion', 'asmTextWidthMode',
    'asmShapeType', 'arrowHeadSize', 'arrowHeadStyle',
    'ttsObjectId', 'ttsScript', 'ttsScriptMode', 'ttsCarrier', 'ttsMuted', 'ttsMutedOrderIndex'
  ];
  const FRAGMENT_STYLE_CLASSES = ['fade-out', 'fade-up', 'fade-down', 'fade-left', 'fade-right', 'grow', 'shrink', 'zoom-in', 'current-visible'];
  const STRUCTURE_MODES = ['normal', 'matrix', 'binary_tree', 'heap', 'segment_tree', 'BIT', 'disk', 'stack', 'queue'];
  const STRUCTURE_MODE_LABELS = Object.freeze({
    normal: 'Array',
    matrix: '2D Array',
    binary_tree: 'Tree',
    heap: 'Heap',
    segment_tree: 'Segment Tree',
    BIT: 'Binary Indexed Tree',
    disk: 'Disk',
    stack: 'Stack',
    queue: 'Queue'
  });

  function defaultStructureName(mode) {
    return STRUCTURE_MODE_LABELS[mode] || STRUCTURE_MODE_LABELS.normal;
  }

  function isCellGridType(type) {
    return type === 'structure' || type === 'table';
  }

  function isCellGridWidget(widget) {
    return isCellGridType(widget?.type);
  }

  const KNOWN_WIDGET_TYPES = new Set(['latex', 'code', 'structure', 'table', 'video']);

  const TABLE_UNSUPPORTED_STRUCTURE_STYLE_FIELDS = [
    'highlightColor', 'focusColor', 'pointColor', 'markColor', 'backgroundColor',
    'highlightIndices', 'focusIndices', 'pointIndices', 'markIndices', 'backgroundIndices',
    'annotationIndices', 'annotationColor', 'annotationText', 'annotationLabels', 'cellStyles'
  ];

  function stripTableStructureStyles(widget) {
    TABLE_UNSUPPORTED_STRUCTURE_STYLE_FIELDS.forEach(field => delete widget[field]);
    return widget;
  }

  function randomId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  // -----------------------------------------------------------------------------
  // 預設 deck 與新建資料
  // 預設值只用於首次建立；載入的任何外部資料仍需經 normalizeDeck 補齊欄位與移除不支援狀態。
  // -----------------------------------------------------------------------------
  const defaultDeck = {
    ttsSettings: {
      rate: 1.2,
      volume: 0.3
    },
    groups: [
      {
        id: randomId(),
        slides: [
          {
            id: randomId(),
            canvas: { objects: [] },
            widgets: []
          }
        ]
      }
    ]
  };

  // -----------------------------------------------------------------------------
  // 執行期狀態與服務控制代碼
  // 依網址來源隔離本機草稿，並集中保存目前頁面、選取、歷史與非同步工作的狀態。
  // -----------------------------------------------------------------------------
  const DRAFT_KEY = deckUid ? `${STORAGE_KEY}:deck:${deckUid}`
    : shareToken ? `${STORAGE_KEY}:share:${shareToken}` : STORAGE_KEY;
  const draftStore = window.ASMSlideStorage.create(window.indexedDB, window.localStorage);
  const traceRefreshStates = new Map();
  let lastCloudStatus = { state: 'loading', text: '正在載入…' };
  const traceStore = window.ASMSlideTraceStore.create(window.ASMSlideStorage, draftStore, null, async animation => {
    setCloudStatus('loading', '動畫需要更新，正在取得新版結果…');
    try {
      return await rebuildSlideAnimation(animation);
    } catch (error) {
      setCloudStatus('error', `動畫自動重建失敗：${error.message}`);
      throw new Error(`Trace 自動更新失敗：${error.message}；請按重試，或在編輯器 RUN`);
    }
  }, {
    status: async (trace, animation) => {
      await window.ASMTraceVersionCheck.check();
      return window.ASMTraceProvenance.status(trace, animation.code, animation.input);
    },
    onState: (animation, status) => {
      if (status.kind === 'current') traceRefreshStates.delete(animation);
      else traceRefreshStates.set(animation, status);
      renderCloudStatus();
    }
  });
  // 用投影片保存的程式與輸入重新產生動畫：成功才換掉結果並存檔（公開範例只寫本機副本），
  // 失敗時拋出錯誤、原動畫原封不動。過期自動更新與畫布 RUN 共用此流程。
  async function rebuildSlideAnimation(animation) {
    const queued = progressiveRebuildSession?.entries.find(entry => entry.slide.animation === animation && ['pending', 'running'].includes(entry.state));
    if (queued) {
      const prepared = await queued.finished;
      return traceStore.materializeAnimation(prepared);
    }
    const sourceRevision = JSON.stringify(animation);
    const rebuilt = await window.ASMDeck.rebuildMissingAnimation(animation);
    if (window.ASMTraceProvenance.status(rebuilt.traceDocument, rebuilt.code, rebuilt.input).kind !== 'current') {
      throw new Error('更新結果版本仍不相符，請重新整理後重試');
    }
    const current = orderedDeckSlides().filter(entry => entry.slide.animation === animation);
    if (!current.length || JSON.stringify(animation) !== sourceRevision) return rebuilt; // Never overwrite a newer edit/import.
    const detached = await traceStore.detachDeck({ groups: [{ slides: [{ animation: rebuilt }] }] },
      { upload: canSaveRemoteDeck() });
    // Keep the same object identity so waiting iframe messages remain valid.
    for (const key of Object.keys(animation)) delete animation[key];
    Object.assign(animation, detached.groups[0].slides[0].animation);
    delete animation.cacheKind;
    await saveDeck({ history: false });
    return rebuilt;
  }
  let deck = normalizeDeck(clone(defaultDeck));
  let lastSavedDeckJson = null;
  let archiveCover = {};
  if (!sampleId) try { archiveCover = JSON.parse(localStorage.getItem(`${DRAFT_KEY}:cover`) || '{}'); } catch {}
  let coverSourceKey = archiveCover.thumbnailSourceHash || null;
  let coverThumbnail = archiveCover.thumbnail || '';

  async function getCoverThumbnail() {
    const first = deck.groups.find(group => group.slides?.length)?.slides[0];
    const key = await window.ASMDeck.sha256(JSON.stringify(first || null));
    if (key !== coverSourceKey) {
      coverThumbnail = window.AlgoDeckThumbnail ? await window.AlgoDeckThumbnail.create(deck) : '';
      coverSourceKey = key;
    }
    archiveCover.thumbnail = coverThumbnail;
    archiveCover.thumbnailSourceHash = coverSourceKey;
    if (!sampleId) try { localStorage.setItem(`${DRAFT_KEY}:cover`, JSON.stringify(archiveCover)); } catch {}
    return coverThumbnail;
  }
  let localSaveRevision = 0;
  let reveal = null;
  let revealReady = false;
  let currentH = 0;
  let currentV = 0;
  // Navigation belongs to this browser tab and deck, not to shared deck content.
  // Keep stable slide IDs so reordering does not restore an unrelated slide.
  const POSITION_KEY = `${DRAFT_KEY}:position`;
  function rememberSlidePosition() {
    const slideId = getSlide()?.id;
    if (!slideId) return;
    try { sessionStorage.setItem(POSITION_KEY, JSON.stringify({ slideId })); } catch {}
  }

  function restoreSlidePosition() {
    try {
      const position = JSON.parse(sessionStorage.getItem(POSITION_KEY) || 'null');
      if (!position?.slideId) return;
      for (let h = 0; h < deck.groups.length; h++) {
        const v = deck.groups[h].slides.findIndex(slide => slide.id === position.slideId);
        if (v >= 0) { currentH = h; currentV = v; return; }
      }
    } catch {}
    // Missing/deleted slides and unavailable storage safely use the first slide.
  }

  let pendingTool = null;
  let slideViewportZoom = 1;
  let overviewViewportZoom = 1;
  let suppressCanvasSave = false;
  let suppressHistory = false;
  let activeColorTarget = 'text';
  let activeStructureStyleCell = null;
  let iroPicker = null;
  let suppressIroChange = false;
  let structureStylePickerHoverMode = false;
  let structureStylePickerPointerActive = false;
  let structureStylePickerCloseTimer = null;
  let pendingColorHistory = false;
  let pendingHistoryTimer = null;
  let colorSwatchPreview = null;
  let textSelection = null;
  let selectedWidgetId = null;
  const selectedWidgetKeys = new Set();
  let overviewSelectedSlideId = null;
  let overviewSelectedSlideIds = new Set();
  let overviewSelectionAnchorId = null;
  let draggedSlideId = null;
  let pointerDrag = null;
  let dropPreview = null;
  let overviewDropLine = null;
  let overviewDropPlaceholder = null;
  let suppressOverviewClick = false;
  let overviewPanX = 0;
  let overviewPanY = 0;
  let suppressOverviewScrollbar = false;
  let customOverviewOpen = false;
  let customOverviewDrag = null;
  const slideOrderThumbnailCache = new Map();
  let suppressCustomOverviewClick = false;
  let customOverviewRightMouseDown = false;
  let slideClipboard = [];
  let slideMutationInFlight = false;
  const slidePageEnteringIds = new Set();
  const overviewPageEnteringIds = new Set();
  let objectClipboard = { fabric: [], widgets: [], cut: false };
  let history = [];
  let historyIndex = -1;
  let historyTextSelections = [];
  let textEditSession = null;
  let textInputWindowResume = null;
  let textEditSaveTimer = null;
  let editingAlgorithmSlideId = null;
  // 編輯動畫時搬進完整頁面的那個投影片動畫 iframe，以及它原本在投影片中的位置。
  let editingAlgorithmFrame = null;
  let editingAlgorithmFrameHome = null;
  let algorithmEditorBusy = false;
  let pendingAlgorithmEditorSave = null;
  let pendingAlgorithmExportSnapshot = null;
  let modeLayoutAnimationTimer = null;
  let activeFabricAutoAnimation = null;
  let activeCodeAutoAnimation = null;
  let activeStructureAutoAnimation = null;
  let fabricBuildPromise = Promise.resolve();
  let fabricBuildGeneration = 0;
  let cloudDeckReady = false;
  let cloudSaveTimer = null;
  let cloudSaveInFlight = false;
  let cloudSaveQueued = false;
  let cloudDeckTitle = '未命名投影片';
  let sharedAccess = null;
  let currentShareSettings = { mode: 'private', view_token: null, edit_token: null };
  let pendingProgressiveRebuild = null;
  let progressiveRebuildSession = null;
  let progressiveRebuildGeneration = 0;
  let activeStructureContext = null;
  let selectedStructureCell = null;
  let additiveCanvasSelectionGesture = false;
  let activeStructureInlineEditor = null;
  let structureCellClickTimer = null;
  let expandedTtsObjectKey = null;
  let ttsPointerSort = null;
  let suppressTtsOrderClick = false;
  let ttsEditorSyncFrame = null;
  let ttsVoiceLoading = false;
  const ttsPlayback = {
    active: false,
    paused: false,
    session: 0,
    slideId: null,
    segments: [],
    segmentIndex: 0,
    utterance: null,
    sleepTimer: null,
    sleepEndsAt: 0,
    sleepRemaining: 0,
    sourceText: '',
    highlightStart: -1,
    highlightEnd: -1,
    fabricHighlights: [],
    widgetHighlights: [],
    currentObjectKey: null
  };

  const slidesRoot = document.getElementById('slidesRoot');
  const overviewHScrollbar = document.getElementById('overviewHScrollbar');
  const overviewVScrollbar = document.getElementById('overviewVScrollbar');
  const overviewHScrollContent = document.getElementById('overviewHScrollContent');
  const overviewVScrollContent = document.getElementById('overviewVScrollContent');
  const overviewEventShield = document.getElementById('overviewEventShield');
  const customOverview = document.getElementById('customOverview');
  const customOverviewViewport = document.getElementById('customOverviewViewport');
  const customOverviewBoard = document.getElementById('customOverviewBoard');
  const exportDeckBtn = document.getElementById('exportDeckBtn');
  const downloadDeckBtn = document.getElementById('downloadDeckBtn');
  const deckDownloadMenu = document.getElementById('deckDownloadMenu');
  const importDeckBtn = document.getElementById('importDeckBtn');
  const importDeckInput = document.getElementById('importDeckInput');
  const shareDeckBtn = document.getElementById('shareDeckBtn');
  const sampleShareDialog = document.getElementById('sampleShareDialog');
  const sampleShareUrl = document.getElementById('sampleShareUrl');
  const sampleShareStatus = document.getElementById('sampleShareStatus');
  const copySampleShareUrlBtn = document.getElementById('copySampleShareUrlBtn');
  const sharedAccessBadge = document.getElementById('sharedAccessBadge');
  if (sampleId) sharedAccessBadge?.remove();
  const shareDialog = document.getElementById('shareDialog');
  const shareForm = document.getElementById('shareForm');
  const closeShareDialogBtn = document.getElementById('closeShareDialogBtn');
  const cancelShareDialogBtn = document.getElementById('cancelShareDialogBtn');
  const saveShareSettingsBtn = document.getElementById('saveShareSettingsBtn');
  const shareLinks = document.getElementById('shareLinks');
  const editShareLinkGroup = document.getElementById('editShareLinkGroup');
  const viewShareUrl = document.getElementById('viewShareUrl');
  const editShareUrl = document.getElementById('editShareUrl');
  const copyViewShareUrlBtn = document.getElementById('copyViewShareUrlBtn');
  const copyEditShareUrlBtn = document.getElementById('copyEditShareUrlBtn');
  const shareDialogStatus = document.getElementById('shareDialogStatus');
  const cloudSaveStatus = document.getElementById('cloudSaveStatus');
  const slideZoomOutBtn = document.getElementById('slideZoomOutBtn');
  const slideZoomInBtn = document.getElementById('slideZoomInBtn');
  const slideZoomResetBtn = document.getElementById('slideZoomResetBtn');
  const slideZoomValue = document.getElementById('slideZoomValue');
  const objectToolbar = document.getElementById('objectToolbar');
  const alignmentToolbar = document.getElementById('alignmentToolbar');
  const snapGuideLayer = document.getElementById('snapGuideLayer');
  const structureContextMenu = document.getElementById('structureContextMenu');
  const ttsScriptPlaybackText = document.getElementById('ttsScriptPlaybackText');
  const ttsScriptSource = document.getElementById('ttsScriptSource');
  const ttsObjectOrderList = document.getElementById('ttsObjectOrderList');
  const ttsAddCarrierBtn = document.getElementById('ttsAddCarrierBtn');
  const ttsTransport = document.getElementById('ttsTransport');
  const ttsPanelToggleBtn = document.getElementById('ttsPanelToggleBtn');
  const ttsPanelCloseBtn = document.getElementById('ttsPanelCloseBtn');
  const ttsObjectBtn = document.getElementById('ttsObjectBtn');
  const ttsObjectEditorPopover = document.getElementById('ttsObjectEditorPopover');
  const ttsObjectEditorTitle = document.getElementById('ttsObjectEditorTitle');
  const ttsObjectEditorMode = document.getElementById('ttsObjectEditorMode');
  const ttsObjectScriptInput = document.getElementById('ttsObjectScriptInput');
  const ttsObjectMuteBtn = document.getElementById('ttsObjectMuteBtn');
  const ttsObjectResetBtn = document.getElementById('ttsObjectResetBtn');
  const ttsObjectEditorCloseBtn = document.getElementById('ttsObjectEditorCloseBtn');
  const ttsPlayPauseBtn = document.getElementById('ttsPlayPauseBtn');
  const ttsStopBtn = document.getElementById('ttsStopBtn');
  const ttsPlaybackStatus = document.getElementById('ttsPlaybackStatus');
  const ttsRateInput = document.getElementById('ttsRateInput');
  const ttsRateValue = document.getElementById('ttsRateValue');
  const ttsVolumeInput = document.getElementById('ttsVolumeInput');
  const ttsVolumeValue = document.getElementById('ttsVolumeValue');
  const ttsEngineBrowser = document.getElementById('ttsEngineBrowser');
  const ttsEngineCustom = document.getElementById('ttsEngineCustom');
  const ttsPregen = document.getElementById('ttsPregen');
  const ttsPregenBtn = document.getElementById('ttsPregenBtn');
  const ttsPregenStatus = document.getElementById('ttsPregenStatus');
  const fontFamilySelect = document.getElementById('fontFamilySelect');
  const fontSizeInput = document.getElementById('fontSizeInput');
  const inlineScriptsBtn = document.getElementById('inlineScriptsBtn');
  const boldBtn = document.getElementById('boldBtn');
  const italicBtn = document.getElementById('italicBtn');
  const underlineBtn = document.getElementById('underlineBtn');
  const strikeBtn = document.getElementById('strikeBtn');
  const alignCycleBtn = document.getElementById('alignCycleBtn');
  const listStyleBtn = document.getElementById('listStyleBtn');
  const textColorBtn = document.getElementById('textColorBtn');
  const bgColorBtn = document.getElementById('bgColorBtn');
  const shapeStrokeBtn = document.getElementById('shapeStrokeBtn');
  const shapeColorBtn = document.getElementById('shapeColorBtn');
  const iroPopup = document.getElementById('iroPopup');
  const avColorSwatches = document.getElementById('avColorSwatches');
  const shapeStrokeWidthInput = document.getElementById('shapeStrokeWidthInput');
  const shapeStrokeWidthValue = document.getElementById('shapeStrokeWidthValue');
  const shapeCornerRadiusControls = document.getElementById('shapeCornerRadiusControls');
  const shapeCornerRadiusInput = document.getElementById('shapeCornerRadiusInput');
  const shapeCornerRadiusValue = document.getElementById('shapeCornerRadiusValue');
  const shapeArrowControls = document.getElementById('shapeArrowControls');
  const shapeArrowSizeInput = document.getElementById('shapeArrowSizeInput');
  const shapeArrowSizeValue = document.getElementById('shapeArrowSizeValue');
  const shapeArrowStyleChoices = document.getElementById('shapeArrowStyleChoices');
  const shapeLineStyleChoices = document.getElementById('shapeLineStyleChoices');
  if (iroPopup && iroPopup.parentElement !== document.body) document.body.appendChild(iroPopup);
  const shapeMenu = document.getElementById('shapeMenu');
  const shapeMenuBtn = document.getElementById('shapeMenuBtn');
  const structureMenu = document.getElementById('structureMenu');
  const structureMenuBtn = document.getElementById('structureMenuBtn');
  const editorChrome = document.getElementById('editorChrome');
  const overviewChrome = document.getElementById('overviewChrome');
  const defaultToolPanel = document.getElementById('defaultToolPanel');
  const slideOrderToggleBtn = document.getElementById('slideOrderToggleBtn');
  const overviewSidebarPanel = document.getElementById('overviewSidebarPanel');
  const overviewDeleteSlideBtn = document.getElementById('overviewDeleteSlideBtn');
  const latexEditorPanel = document.getElementById('latexEditorPanel');
  const videoEditorPanel = document.getElementById('videoEditorPanel');
  const videoUrlInput = document.getElementById('videoUrlInput');
  const videoUrlStatus = document.getElementById('videoUrlStatus');
  const videoStartInput = document.getElementById('videoStartInput');
  const videoEndInput = document.getElementById('videoEndInput');
  const videoTitleInput = document.getElementById('videoTitleInput');
  const videoAutoplayInput = document.getElementById('videoAutoplayInput');
  const videoMutedInput = document.getElementById('videoMutedInput');
  const videoInsertDialog = document.getElementById('videoInsertDialog');
  const videoInsertUrl = document.getElementById('videoInsertUrl');
  const videoInsertPoster = document.getElementById('videoInsertPoster');
  const videoInsertStatus = document.getElementById('videoInsertStatus');
  const confirmVideoInsertBtn = document.getElementById('confirmVideoInsertBtn');
  const codeEditorPanel = document.getElementById('codeEditorPanel');
  const structureEditorPanel = document.getElementById('structureEditorPanel');
  const tableEditorPanel = document.getElementById('tableEditorPanel');
  const latexEditorInput = document.getElementById('latexEditorInput');
  const openCodeEditorBtn = document.getElementById('openCodeEditorBtn');
  const codeEditorModal = document.getElementById('codeEditorModal');
  const codeAceEditorEl = document.getElementById('codeAceEditor');
  const codeEditorModalStatus = document.getElementById('codeEditorModalStatus');
  const closeCodeEditorModalBtn = document.getElementById('closeCodeEditorModalBtn');
  const saveCodeEditorModalBtn = document.getElementById('saveCodeEditorModalBtn');
  const codeLanguageSelect = document.getElementById('codeLanguageSelect');
  const latexFontSizeInput = document.getElementById('latexFontSizeInput');
  const codeFontSizeInput = document.getElementById('codeFontSizeInput');
  const codeFocusLinesInput = document.getElementById('codeFocusLinesInput');
  const codeShowLineNumbersInput = document.getElementById('codeShowLineNumbersInput');
  const exitStructureEditorBtn = document.getElementById('exitStructureEditorBtn');
  const exitTableEditorBtn = document.getElementById('exitTableEditorBtn');
  const structureModeSelect = document.getElementById('structureModeSelect');
  const structureNameInput = document.getElementById('structureNameInput');
  const structureTreeControls = document.getElementById('structureTreeControls');
  const structureTreeLayoutSelect = document.getElementById('structureTreeLayoutSelect');
  const structureTreeDirectionSelect = document.getElementById('structureTreeDirectionSelect');
  const structureTreeArrowColorInput = document.getElementById('structureTreeArrowColorInput');
  const structureIndexModeSelect = document.getElementById('structureIndexModeSelect');
  const structureIndexBaseSelect = document.getElementById('structureIndexBaseSelect');
  const structureLengthControl = document.getElementById('structureLengthControl');
  const structureLengthInput = document.getElementById('structureLengthInput');
  const structureItemsPerRowInput = document.getElementById('structureItemsPerRowInput');
  const structureGapInput = document.getElementById('structureGapInput');
  const structureCellSizeInput = document.getElementById('structureCellSizeInput');
  const structureFontSizeInput = document.getElementById('structureFontSizeInput');
  const structureBaseFillInput = document.getElementById('structureBaseFillInput');
  const structureBorderColorInput = document.getElementById('structureBorderColorInput');
  const structureTextColorInput = document.getElementById('structureTextColorInput');
  const structureLineColorInput = document.getElementById('structureLineColorInput');
  const structureAnnotationTextInput = document.getElementById('structureAnnotationTextInput');
  const structureFrameBackgroundControls = document.getElementById('structureFrameBackgroundControls');
  const structureFrameBackgroundEnabledInput = document.getElementById('structureFrameBackgroundEnabledInput');
  const structureFrameBackgroundColorInput = document.getElementById('structureFrameBackgroundColorInput');
  const tableRowsInput = document.getElementById('tableRowsInput');
  const tableColumnsInput = document.getElementById('tableColumnsInput');
  const tableHeaderRowInput = document.getElementById('tableHeaderRowInput');
  const tableHeaderColumnInput = document.getElementById('tableHeaderColumnInput');
  const tableHeaderFillInput = document.getElementById('tableHeaderFillInput');
  const tableBodyFillInput = document.getElementById('tableBodyFillInput');
  const tableBorderColorInput = document.getElementById('tableBorderColorInput');
  const tableTextColorInput = document.getElementById('tableTextColorInput');
  const structureColorBindings = [
    { target: 'structure-annotation', field: 'annotationColor', style: 'annotation', fallback: '#000000' },
    { target: 'structure-tree-arrow', button: structureTreeArrowColorInput, field: 'treeArrowColor' },
    { target: 'structure-frame-background', button: structureFrameBackgroundColorInput, field: 'frameBackgroundColor' },
    { target: 'table-header-fill', button: tableHeaderFillInput, field: 'tableHeaderFill', fallback: '#d9efeb' },
    { target: 'table-body-fill', button: tableBodyFillInput, field: 'tableBodyFill', fallback: '#ffffff' },
    { target: 'table-border', button: tableBorderColorInput, field: 'tableBorderColor', fallback: '#344247' },
    { target: 'table-text', button: tableTextColorInput, field: 'tableTextColor', fallback: '#1f282d' },
    { target: 'structure-highlight', field: 'highlightColor', style: 'highlight', fallback: structureStyleDefaults().highlight },
    { target: 'structure-focus', field: 'focusColor', style: 'focus', fallback: structureStyleDefaults().focus },
    { target: 'structure-point', field: 'pointColor', style: 'point', fallback: structureStyleDefaults().point },
    { target: 'structure-mark', field: 'markColor', style: 'mark', fallback: structureStyleDefaults().mark },
    { target: 'structure-background', field: 'backgroundColor', style: 'background', fallback: structureStyleDefaults().background }
  ];
  const animationEditorPanel = document.getElementById('animationEditorPanel');
  const layerToTopBtn = document.getElementById('layerToTopBtn');
  const layerUpBtn = document.getElementById('layerUpBtn');
  const layerDownBtn = document.getElementById('layerDownBtn');
  const layerToBottomBtn = document.getElementById('layerToBottomBtn');
  const shapeEditorControls = document.getElementById('shapeEditorControls');
  const shapeChoiceButtons = Array.from(document.querySelectorAll('[data-shape-choice]'));
  const SHAPE_PREFERENCES_KEY = 'asm_slide_shape_preferences_v1';
  let shapePreferences = { arrowHeadStyle: 'open', lineStyle: 'solid' };
  try {
    const saved = JSON.parse(localStorage.getItem(SHAPE_PREFERENCES_KEY) || '{}');
    if (['open', 'triangle', 'diamond', 'circle'].includes(saved.arrowHeadStyle)) shapePreferences.arrowHeadStyle = saved.arrowHeadStyle;
    if (['solid', 'dashed'].includes(saved.lineStyle)) shapePreferences.lineStyle = saved.lineStyle;
  } catch (error) { console.warn('無法讀取圖形偏好，使用預設樣式', error); }

  function rememberShapePreferences(patch) {
    shapePreferences = { ...shapePreferences, ...patch };
    try { localStorage.setItem(SHAPE_PREFERENCES_KEY, JSON.stringify(shapePreferences)); }
    catch (error) { console.warn('無法保存圖形偏好，本次選擇仍生效', error); }
    refreshShapeChoiceIcons(currentFabricCanvas()?.getActiveObject());
  }

  function shapeDashArray(style, width = 1) {
    return style === 'dashed' ? [Math.max(8, width * 3), Math.max(6, width * 2)] : null;
  }

  function refreshShapeChoiceIcons(selected = null) {
    const selectedType = selected ? shapeType(selected) : null;
    const head = selectedType === 'arrow' && ['open', 'triangle', 'diamond', 'circle'].includes(selected.arrowHeadStyle)
      ? selected.arrowHeadStyle : shapePreferences.arrowHeadStyle;
    const lineStyle = ['arrow', 'line'].includes(selectedType)
      ? (selected.strokeDashArray?.some(value => Number(value) > 0) ? 'dashed' : 'solid') : shapePreferences.lineStyle;
    const heads = {
      open: '<path d="M18 5L27 12L18 19"/>',
      triangle: '<path d="M28 12L17 5V19Z" fill="currentColor" stroke="none"/>',
      diamond: '<path d="M29 12L22 5L15 12L22 19Z" fill="currentColor" stroke="none"/>',
      circle: '<circle cx="23" cy="12" r="6" fill="currentColor" stroke="none"/>'
    };
    for (const type of ['arrow', 'line']) {
      for (const button of document.querySelectorAll(`[data-shape-choice="${type}"], [data-shape="${type}"]`)) {
        const svg = button.querySelector('svg');
        if (!svg) continue;
        const end = type === 'line' ? 29 : head === 'open' ? 27 : head === 'triangle' ? 17 : head === 'diamond' ? 15 : 17;
        const preview = `${type}:${head}:${lineStyle}`;
        if (svg.dataset.shapePreview !== preview) {
          svg.setAttribute('viewBox', '0 0 32 24');
          svg.innerHTML = `<path d="M3 12H${end}"${lineStyle === 'dashed' ? ' stroke-dasharray="4 3"' : ''}/>${type === 'arrow' ? heads[head] : ''}`;
          svg.dataset.shapePreview = preview;
        }
        button.dataset.cachedLineStyle = shapePreferences.lineStyle;
        button.dataset.previewLineStyle = lineStyle;
        if (type === 'arrow') {
          button.dataset.cachedArrowHeadStyle = shapePreferences.arrowHeadStyle;
          button.dataset.previewArrowHeadStyle = head;
        }
      }
    }
  }
  const transitionIdInput = document.getElementById('transitionIdInput');
  const fragmentEnabledInput = document.getElementById('fragmentEnabledInput');
  const fragmentStyleSelect = document.getElementById('fragmentStyleSelect');
  const fragmentIndexInput = document.getElementById('fragmentIndexInput');
  const algorithmEditSlideBtn = document.getElementById('algorithmEditSlideBtn');
  const algorithmSidebarBlock = document.getElementById('algorithmSidebarBlock');
  const algorithmSlideInput = document.getElementById('algorithmSlideInput');
  const algorithmSlideRunBtn = document.getElementById('algorithmSlideRunBtn');
  const algorithmSlideStatus = document.getElementById('algorithmSlideStatus');
  const algorithmSlideError = document.getElementById('algorithmSlideError');
  const algorithmEditAlert = algorithmEditSlideBtn?.querySelector('.algorithm-edit-alert');
  let aceCodeEditor = null;
  let editingCodeWidgetId = null;

  function f() {
    return window.fabric;
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function createBlankSlide(title = 'New slide') {
    return {
      id: randomId(),
      ttsScript: '',
      ttsOrder: [],
      canvas: {
        objects: [
          {
            type: 'i-text',
            left: 120,
            top: 112,
            width: 600,
            text: title,
            fill: '#1f282d',
            fontSize: 44,
            fontFamily: DEFAULT_FONT_FAMILY,
            fontWeight: 'bold',
            styles: {}
          }
        ]
      }
    };
  }

  function createAlgorithmAnimationSlide() {
    return {
      id: randomId(),
      kind: 'algorithm-animation',
      ttsScript: '',
      ttsOrder: [],
      canvas: { objects: [] },
      widgets: [],
      animation: normalizeAlgorithmAnimation()
    };
  }

  function cloneSlideForPaste(slide) {
    const cloned = clone(slide);
    const canvas = normalizeCanvasJson(cloned.canvas);
    const ttsIdMap = new Map();
    canvas.objects = (canvas.objects || []).map(object => {
      const oldKey = `fabric:${object.ttsObjectId}`;
      const ttsObjectId = randomId();
      ttsIdMap.set(oldKey, `fabric:${ttsObjectId}`);
      return {
        ...object,
        fragmentProxyId: randomId(),
        ttsObjectId
      };
    });
    const widgets = normalizeWidgets(slide.widgets).map(widget => {
      const oldKey = `widget:${widget.id}`;
      const id = randomId();
      ttsIdMap.set(oldKey, `widget:${id}`);
      return {
        ...clone(widget),
        id
      };
    });
    return {
      ...cloned,
      id: randomId(),
      canvas,
      widgets,
      ttsOrder: (Array.isArray(slide.ttsOrder) ? slide.ttsOrder : [])
        .map(key => ttsIdMap.get(key))
        .filter(Boolean)
    };
  }

  function normalizeTtsObjectFields(source = {}) {
    const hasManualScript = source.ttsScriptMode === 'manual'
      || (typeof source.ttsScript === 'string' && source.ttsScript.length > 0);
    return {
      ttsScript: typeof source.ttsScript === 'string' ? source.ttsScript : '',
      ttsScriptMode: hasManualScript ? 'manual' : 'auto',
      ttsCarrier: source.ttsCarrier === true,
      ttsMuted: source.ttsMuted === true,
      ttsMutedOrderIndex: source.ttsMutedOrderIndex !== null
        && source.ttsMutedOrderIndex !== ''
        && Number.isInteger(Number(source.ttsMutedOrderIndex))
        ? Math.max(0, Number(source.ttsMutedOrderIndex))
        : null
    };
  }

  function normalizeTtsSettings(settings = {}) {
    const rate = Number(settings.rate);
    const volume = Number(settings.volume);
    return {
      rate: Math.min(2, Math.max(0.5, Number.isFinite(rate) ? rate : 1.2)),
      volume: Math.min(1, Math.max(0, Number.isFinite(volume) ? volume : 0.3))
    };
  }

  // -----------------------------------------------------------------------------
  // Deck 正規化與本機儲存
  // 所有載入入口先把舊資料轉成目前 schema；儲存時則先同步畫布，再更新草稿、歷史與雲端排程。
  // -----------------------------------------------------------------------------
  function normalizeDeck(raw) {
    if (raw && Array.isArray(raw.groups)) {
      raw.ttsSettings = normalizeTtsSettings(raw.ttsSettings);
      raw.groups = raw.groups
        .filter(group => group && Array.isArray(group.slides) && group.slides.length)
        .map(group => ({
          id: group.id || randomId(),
          slides: group.slides.map(normalizeSlide)
        }));
      return raw.groups.length ? raw : clone(defaultDeck);
    }

    if (raw && Array.isArray(raw.slides)) {
      return {
        ttsSettings: normalizeTtsSettings(raw.ttsSettings),
        groups: raw.slides.map(slide => ({
          id: randomId(),
          slides: [normalizeSlide(slide)]
        }))
      };
    }

    return clone(defaultDeck);
  }

  function saveDeck({ history: pushHistory = true, cloud = true } = {}) {
    const serializedDeck = JSON.stringify(deck);
    if (lastSavedDeckJson !== null && lastSavedDeckJson !== serializedDeck) archiveCover.updatedAt = new Date().toISOString();
    lastSavedDeckJson = serializedDeck;
    if (!sampleId) try { localStorage.setItem(`${DRAFT_KEY}:cover`, JSON.stringify(archiveCover)); } catch {}
    const revision = ++localSaveRevision;
    document.body.dataset.localDeckRevision = String(revision);
    document.body.dataset.lastDeckSaveCloud = String(cloud);
    document.body.dataset.lastDeckSaveHistory = String(pushHistory);
    document.body.dataset.localDeckSave = 'pending';
    document.body.dataset.localDeckChars = String(serializedDeck.length);
    document.body.dataset.deckPersistence = sampleId ? 'page' : 'persistent';
    const localSave = (sampleId ? Promise.resolve() : draftStore.saveDeck(DRAFT_KEY, serializedDeck, traceStore.retainedKeys(), {
      allowMissingTraces: true
    })).then(() => {
      if (revision === localSaveRevision) {
        document.body.dataset.localDeckSave = 'saved';
        if (isLocalCopy() || (!deckUid && !shareToken)) setCloudStatus('saved', sampleId ? '僅本次開啟，重新整理後還原' : '本機已儲存');
      }
      return true;
    }).catch(error => {
      console.warn('Failed to save IndexedDB draft; cloud save will continue', error);
      if (revision === localSaveRevision) {
        document.body.dataset.localDeckSave = 'failed';
        if (!canSaveRemoteDeck()) setCloudStatus('error', `本機儲存失敗：${error.message}`);
      }
      return false;
    });
    updateDiagnostics();
    if (pushHistory && !suppressHistory) pushHistorySnapshot(serializedDeck);
    if (cloud) scheduleCloudSave();
    if (ttsTransport?.dataset.expanded === 'true' && !ttsEditorSyncFrame) {
      ttsEditorSyncFrame = requestAnimationFrame(() => {
        ttsEditorSyncFrame = null;
        syncTtsEditor();
      });
    }
    return localSave;
  }

  function authToken() {
    return localStorage.getItem(TOKEN_KEY);
  }

  function setCloudStatus(state, text) {
    lastCloudStatus = { state, text };
    renderCloudStatus();
  }

  function renderCloudStatus() {
    if (!cloudSaveStatus) return;
    const { state } = lastCloudStatus;
    let { text } = lastCloudStatus;
    const liveAnimations = new Set(orderedDeckSlides().map(entry => entry.slide.animation));
    for (const animation of traceRefreshStates.keys()) if (!liveAnimations.has(animation)) traceRefreshStates.delete(animation);
    const traceState = [...traceRefreshStates.values()][0];
    cloudSaveStatus.dataset.traceState = traceState?.kind || '';
    if (traceState && state !== 'error') text = traceState.message || '動畫需要更新';
    cloudSaveStatus.dataset.state = state;
    const label = cloudSaveStatus.querySelector('.cloud-status-text');
    if (label) label.textContent = text;
  }

  function redirectToLogin() {
    const next = `${window.location.pathname}${window.location.search}`;
    window.location.replace(`/?next=${encodeURIComponent(next)}`);
  }

  function canSaveRemoteDeck() {
    return !sampleId && (shareToken ? sharedAccess === 'edit' : Boolean(deckUid));
  }

  function isLocalCopy() {
    return Boolean(sampleId) || (Boolean(shareToken) && sharedAccess === 'local');
  }

  function remoteDeckEndpoint() {
    return shareToken
      ? `/api/shared-slides/${encodeURIComponent(shareToken)}`
      : `/api/slides/${encodeURIComponent(deckUid)}`;
  }

  function applySharedAccessUi() {
    if (!shareToken || !sharedAccess) return;
    const canEdit = isLocalCopy() || sharedAccess === 'edit';
    document.body.classList.toggle('shared-view-only', !canEdit);
    document.body.classList.toggle('shared-edit-access', canEdit);
    if (!canEdit) document.body.classList.remove('asm-edit-mode');
    if (sharedAccessBadge && !sampleId) {
      sharedAccessBadge.hidden = false;
      sharedAccessBadge.textContent = isLocalCopy() ? '分享本機副本' : canEdit ? '共享編輯模式' : '觀賞模式';
    }
  }

  // -----------------------------------------------------------------------------
  // 雲端載入、漸進重建與同步
  // 遠端 deck 先進入可操作狀態，再按目前頁面優先逐張重建重型動畫，避免大型簡報阻塞首次呈現。
  // -----------------------------------------------------------------------------
  async function loadCloudDeck(localDeck) {
    if (sampleId) {
      setCloudStatus('loading', '正在載入公開投影片…');
      const catalogResponse = await fetch('/guest-decks.json', { cache: 'no-store' });
      if (!catalogResponse.ok) throw new Error('公開投影片清單載入失敗');
      const catalog = await catalogResponse.json();
      const entry = catalog.decks.find(item => item.id === sampleId);
      if (!entry) throw new Error('找不到指定的公開投影片');
      // Samples always open the current official archive; edits live only in memory.
      {
        const response = await fetch(entry.archive, { cache: 'no-cache' });
        if (!response.ok) throw new Error('公開投影片載入失敗');
        const archive = await window.ASMDeck.decode(await response.blob());
        deck = normalizeDeck(await traceStore.detachDeck(archive.deck));
      }
      pendingProgressiveRebuild = { mode: 'sample' };
      cloudDeckTitle = entry.title;
      sharedAccess = 'local';
      applySharedAccessUi();
      if (shareDeckBtn) shareDeckBtn.hidden = false;
      document.body.classList.add('sample-deck-ready');
      document.title = `${entry.title} - AlgoShowMaker`;
      setCloudStatus('loading', '公開投影片已載入，正在準備動畫…');
      return;
    }
    if (!deckUid && !shareToken) {
      setCloudStatus('local', '本機草稿');
      return;
    }
    if (deckUid && !authToken()) {
      redirectToLogin();
      throw new Error('Authentication required');
    }

    setCloudStatus('loading', '正在載入...');
    const headers = deckUid ? { Authorization: `Bearer ${authToken()}` } : {};
    const response = await fetch(`${remoteDeckEndpoint()}?traceMode=lazy`, { headers });
    const data = await response.json().catch(() => ({}));

    if (deckUid && (response.status === 401 || response.status === 403)) {
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem('algo_username');
      redirectToLogin();
      throw new Error('Authentication expired');
    }
    if (!response.ok) {
      setCloudStatus('error', data.error || '載入失敗');
      throw new Error(data.error || 'Failed to load deck');
    }

    // Read permission is still checked remotely on every open. View links edit
    // only their token-scoped browser draft, while edit links keep cloud syncing.
    sharedAccess = shareToken ? (data.access === 'view' ? 'local' : data.access) : null;
    if (isLocalCopy()) document.body.classList.remove('asm-edit-mode');
    deck = normalizeDeck(window.ASMAnimationRecipe.deck(isLocalCopy() && localDeck ? localDeck : data.slide.deck));
    cloudDeckTitle = data.slide.title || '未命名投影片';
    if (!isLocalCopy() || !localDeck) {
      let card = {};
      try { card = JSON.parse(sessionStorage.getItem(`asm-deck-card:${deckUid}`) || '{}'); } catch {}
      archiveCover = { ...archiveCover, title: cloudDeckTitle,
        updatedAt: data.slide.updated_at || null, thumbnail: data.slide.cover_thumbnail || '',
        categories: card.categories?.map(category => category.title) || archiveCover.categories || [] };
    }
    cloudDeckReady = true;
    document.title = `${cloudDeckTitle} - AlgoShowMaker`;
    if (shareDeckBtn && deckUid) shareDeckBtn.hidden = false;
    applySharedAccessUi();
    setCloudStatus('saved', isLocalCopy() ? '本機已儲存' : '已儲存');
  }

  function orderedDeckSlides() {
    return deck.groups.flatMap((group, h) => group.slides.map((slide, v) => ({ slide, h, v })));
  }

  function progressiveRebuildLabel(session, active = null) {
    if (!session.total) return session.mode === 'sample' ? '僅本次開啟，重新整理後還原' : '投影片動畫已準備完成';
    if (session.completed >= session.total) {
      if (session.mode === 'sample') return session.pending
        ? `公開投影片・${session.pending} 張動畫需要重新 RUN`
        : '僅本次開啟，重新整理後還原';
      return session.pending
        ? `投影片已載入；${session.pending} 張動畫請修正程式後 RUN`
        : '投影片動畫已準備完成';
    }
    const progress = `${session.completed}/${session.total}`;
    const current = active?.slide?.id === getSlide()?.id ? '目前頁' : '背景';
    return session.mode === 'sample'
      ? `公開投影片已開啟・${current}動畫 ${progress}`
      : `投影片已載入・${current}動畫 ${progress}`;
  }

  function updateProgressiveRebuildStatus(session, active = null) {
    if (progressiveRebuildSession !== session) return;
    // 依序重建的某張完成後，側欄 RUN 與狀態跟著更新（重建期間顯示為執行中）。
    const current = getSlide();
    if (current?.kind === 'algorithm-animation') renderAlgorithmRunState(current);
    document.body.dataset.asmdeckRebuild = session.completed >= session.total ? 'ready' : 'loading';
    document.body.dataset.asmdeckRebuildProgress = `${session.completed}/${session.total}`;
    setCloudStatus(session.completed >= session.total ? 'saved' : 'loading', progressiveRebuildLabel(session, active));
  }

  function prioritizeProgressiveRebuild() {
    // Navigation must not reorder the sequential preparation queue.
    const session = progressiveRebuildSession;
    if (session && session.completed < session.total) updateProgressiveRebuildStatus(session, session.active);
  }

  function nextProgressiveRebuildEntry(session) {
    return session.entries.find(entry => entry.state === 'pending') || null;
  }

  async function runProgressiveRebuild(session) {
    while (progressiveRebuildSession === session) {
      const entry = nextProgressiveRebuildEntry(session);
      if (!entry) break;
      entry.state = 'running';
      session.active = entry;
      updateProgressiveRebuildStatus(session, entry);
      try {
        const sourceRevision = JSON.stringify(entry.slide.animation);
        const animation = await window.ASMDeck.rebuildAnimation(entry.slide.animation);
        if (progressiveRebuildSession !== session) return;
        const cacheKind = animation.cacheKind || 'run';
        delete animation.cacheKind;
        delete animation.rebuild;
        const current = getSlideById(entry.slide.id);
        if (current && JSON.stringify(current.animation) === sourceRevision) {
          const detached = await traceStore.detachDeck({ groups: [{ slides: [{ animation }] }] }, { upload: canSaveRemoteDeck() });
          if (progressiveRebuildSession !== session) return;
          current.animation = detached.groups[0].slides[0].animation;
          refreshAlgorithmSlideInPlace(current);
        }
        session.stats[cacheKind] += 1;
        entry.state = 'ready';
        entry.resolve(current?.animation || animation);
      } catch (error) {
        if (progressiveRebuildSession !== session) return;
        const current = getSlideById(entry.slide.id);
        if (current) {
          current.animation = { ...current.animation, rebuildError: String(error?.message || error) };
          refreshAlgorithmSlideInPlace(current);
        }
        session.pending += 1;
        session.stats.pending += 1;
        entry.state = 'failed';
        entry.reject(error);
      }
      session.completed += 1;
      session.active = null;
      updateProgressiveRebuildStatus(session);
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    if (progressiveRebuildSession !== session) return;
    document.body.dataset.asmdeckLastImportStats = JSON.stringify(session.stats);
    await saveDeck({ history: false, cloud: session.mode === 'import' || (session.mode === 'load' && canSaveRemoteDeck()) });
    updateProgressiveRebuildStatus(session);
  }

  function startProgressiveDeckRebuild({ mode = 'import' } = {}) {
    if (progressiveRebuildSession) for (const entry of progressiveRebuildSession.entries) if (entry.state === 'pending' || entry.state === 'running') entry.reject(new Error('投影片已切換'));
    const allSlides = orderedDeckSlides();
    const entries = allSlides.map((entry, order) => ({ ...entry, order, state: 'pending' }))
      .filter(entry => entry.slide.kind === 'algorithm-animation'
        && entry.slide.animation?.code?.trim()
        && !entry.slide.animation?.traceRef
        && !entry.slide.animation?.traceDocument?.frames?.length);
    for (const entry of entries) {
      entry.finished = new Promise((resolve, reject) => { entry.resolve = resolve; entry.reject = reject; });
      entry.finished.catch(() => {});
    }
    const currentOrder = allSlides.findIndex(entry => entry.h === currentH && entry.v === currentV);
    const session = {
      generation: ++progressiveRebuildGeneration,
      mode,
      entries,
      total: entries.length,
      completed: 0,
      pending: 0,
      focusOrder: Math.max(0, currentOrder),
      active: null,
      stats: { exact: 0, base: 0, run: 0, pending: 0 }
    };
    progressiveRebuildSession = session;
    updateProgressiveRebuildStatus(session);
    if (!entries.length) {
      document.body.dataset.asmdeckLastImportStats = JSON.stringify(session.stats);
      if (session.mode === 'import') scheduleCloudSave();
      return;
    }
    void runProgressiveRebuild(session);
  }

  function scheduleCloudSave() {
    if (!canSaveRemoteDeck() || !cloudDeckReady) return;
    setCloudStatus('pending', '尚未儲存');
    clearTimeout(cloudSaveTimer);
    cloudSaveTimer = setTimeout(syncDeckToCloud, 900);
  }

  async function syncDeckToCloud() {
    if (!canSaveRemoteDeck() || !cloudDeckReady) return;
    if (cloudSaveInFlight) {
      cloudSaveQueued = true;
      return;
    }

    cloudSaveInFlight = true;
    cloudSaveQueued = false;
    setCloudStatus('saving', '儲存中...');
    try {
      const snapshot = JSON.parse(JSON.stringify(deck));
      const coverThumbnail = await getCoverThumbnail();
      const headers = { 'Content-Type': 'application/json' };
      if (deckUid) headers.Authorization = `Bearer ${authToken()}`;
      await ASMSlideCloud.save(snapshot, {
        endpoint: remoteDeckEndpoint(), headers, fetch: window.fetch.bind(window),
        storage: ASMSlideStorage, traceStore, title: cloudDeckTitle, cover_thumbnail: coverThumbnail,
        async onRecovered({ groupIndex, slideIndex, before, animation }) {
          const live = deck.groups[groupIndex]?.slides[slideIndex];
          // A slow save must not overwrite a newer RUN or edit in the live deck.
          if (!live || live.id !== snapshot.groups[groupIndex]?.slides[slideIndex]?.id
            || ASMSlideStorage.canonical(live.animation) !== ASMSlideStorage.canonical(before)) return;
          live.animation = animation;
          await saveDeck({ history: false, cloud: false });
          refreshAlgorithmSlideInPlace(live);
        }
      });
      if (pendingWorkspaceImport) {
        await window.ASMDeckFileDrop.remove(pendingWorkspaceImport);
        const cleanUrl = new URL(location.href);
        cleanUrl.searchParams.delete('importFile');
        window.history.replaceState({}, '', cleanUrl);
        pendingWorkspaceImport = null;
      }
      setCloudStatus('saved', '已儲存');
    } catch (err) {
      console.error('Failed to save cloud deck', err);
      if (err?.status === 401 || err?.status === 403) cloudDeckReady = false;
      setCloudStatus('error', err?.message || '儲存失敗');
    } finally {
      cloudSaveInFlight = false;
      if (cloudSaveQueued) {
        cloudSaveQueued = false;
        syncDeckToCloud();
      }
    }
  }

  // -----------------------------------------------------------------------------
  // 分享權限與匯入匯出
  // 分享對話框只管理存取模式；匯出會建立穩定快照，匯入則回到共同正規化與重建流程。
  // -----------------------------------------------------------------------------
  function setShareDialogStatus(text = '', isError = false) {
    if (!shareDialogStatus) return;
    shareDialogStatus.textContent = text;
    shareDialogStatus.classList.toggle('is-error', isError);
  }

  function sharedDeckUrl(token) {
    if (!token) return '';
    const url = new URL('/slides.html', window.location.origin);
    url.searchParams.set('share', token);
    return url.toString();
  }

  function renderShareSettings(settings) {
    currentShareSettings = {
      mode: settings?.mode || 'private',
      view_token: settings?.view_token || null,
      edit_token: settings?.edit_token || null
    };
    const selected = shareForm?.querySelector(`input[name="shareMode"][value="${currentShareSettings.mode}"]`);
    if (selected) selected.checked = true;

    const viewUrl = sharedDeckUrl(currentShareSettings.view_token);
    const editUrl = sharedDeckUrl(currentShareSettings.edit_token);
    if (viewShareUrl) viewShareUrl.value = viewUrl;
    if (editShareUrl) editShareUrl.value = editUrl;
    if (shareLinks) shareLinks.hidden = !viewUrl;
    if (editShareLinkGroup) editShareLinkGroup.hidden = !editUrl;
  }

  async function ownerShareRequest(method, body) {
    const response = await fetch(`/api/slides/${encodeURIComponent(deckUid)}/share`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authToken()}`
      },
      body: body ? JSON.stringify(body) : undefined
    });
    const data = await response.json().catch(() => ({}));
    if (response.status === 401 || response.status === 403) {
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem('algo_username');
      redirectToLogin();
      throw new Error('登入已過期');
    }
    if (!response.ok) throw new Error(data.error || '分享設定操作失敗');
    return data.share;
  }

  async function openShareDialog() {
    if (!deckUid || !shareDialog) return;
    shareDialog.showModal();
    setShareDialogStatus('正在讀取分享設定...');
    if (saveShareSettingsBtn) saveShareSettingsBtn.disabled = true;
    try {
      renderShareSettings(await ownerShareRequest('GET'));
      setShareDialogStatus();
    } catch (err) {
      setShareDialogStatus(err.message, true);
    } finally {
      if (saveShareSettingsBtn) saveShareSettingsBtn.disabled = false;
    }
  }

  function openSampleShareDialog() {
    if (!sampleId || !sampleShareDialog || !sampleShareUrl) return;
    const url = new URL('/slides.html', window.location.origin);
    url.searchParams.set('sample', sampleId);
    sampleShareUrl.value = url.toString();
    if (sampleShareStatus) sampleShareStatus.textContent = '';
    sampleShareDialog.showModal();
  }

  async function copySampleShareUrl() {
    if (!sampleShareUrl?.value) return;
    try {
      await navigator.clipboard.writeText(sampleShareUrl.value);
    } catch {
      sampleShareUrl.focus();
      sampleShareUrl.select();
      if (!document.execCommand('copy')) {
        if (sampleShareStatus) sampleShareStatus.textContent = '無法自動複製，請選取上方連結手動複製。';
        return;
      }
    }
    if (sampleShareStatus) sampleShareStatus.textContent = '連結已複製。';
  }

  function closeShareDialog() {
    if (shareDialog?.open) shareDialog.close();
  }

  function previewSelectedShareMode() {
    const mode = shareForm?.querySelector('input[name="shareMode"]:checked')?.value || 'private';
    if (mode === currentShareSettings.mode) {
      renderShareSettings(currentShareSettings);
      setShareDialogStatus();
      return;
    }
    if (shareLinks) shareLinks.hidden = true;
    setShareDialogStatus(mode === 'private'
      ? '套用後，現有分享連結會立即失效。'
      : '套用設定後會產生新的分享連結。');
  }

  async function copyShareUrl(input, button) {
    const value = input?.value;
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
    } catch (err) {
      input.focus();
      input.select();
      document.execCommand('copy');
    }
    const original = button.textContent;
    button.textContent = '已複製';
    setTimeout(() => {
      button.textContent = original;
    }, 1200);
  }

  async function saveShareSettings(event) {
    event.preventDefault();
    const mode = shareForm?.querySelector('input[name="shareMode"]:checked')?.value || 'private';
    if (saveShareSettingsBtn) saveShareSettingsBtn.disabled = true;
    setShareDialogStatus('正在套用設定...');
    try {
      renderShareSettings(await ownerShareRequest('PUT', { mode }));
      setShareDialogStatus(mode === 'private' ? '分享已關閉。' : '分享設定已更新。');
    } catch (err) {
      setShareDialogStatus(err.message, true);
    } finally {
      if (saveShareSettingsBtn) saveShareSettingsBtn.disabled = false;
    }
  }

  function editorAnimationExportSnapshot() {
    if (!editingAlgorithmSlideId || !editingAlgorithmFrame) return Promise.resolve(null);
    if (!editingAlgorithmFrame.contentWindow) {
      return Promise.reject(new Error('演算法編輯視窗尚未載入，請稍後再匯出。'));
    }
    const requestId = randomId();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingAlgorithmExportSnapshot = null;
        reject(new Error('演算法編輯器未回傳最新快照；請先儲存或關閉編輯視窗。'));
      }, 10000);
      const slideId = editingAlgorithmSlideId;
      pendingAlgorithmExportSnapshot = {
        requestId, source: editingAlgorithmFrame.contentWindow, slideId,
        resolve(animation) { clearTimeout(timer); pendingAlgorithmExportSnapshot = null;
          resolve({ slideId, animation }); }
      };
      editingAlgorithmFrame.contentWindow.postMessage({
        type: 'asm-request-export-animation-snapshot', requestId
      }, window.location.origin);
    });
  }

  async function exportDeckJson() {
    if (exportDeckBtn?.disabled) return;
    exportDeckBtn.disabled = true;
    try {
      let blob = null;
      if (!blob) {
        const draft = await editorAnimationExportSnapshot();
        // Export saves source/settings even while the sequential run is pending.
        const projected = await window.ASMDeck.project(deck, draft,
          { includePrebuiltTraces: false });
        projected.cover = { ...archiveCover, title: cloudDeckTitle,
          thumbnail: await getCoverThumbnail() };
        blob = await window.ASMDeck.encode(projected);
        // Reuse the already-loaded result locally without putting a second trace in the archive.
        for (const seed of projected.cacheSeeds) {
          if (/^[a-f0-9]{64}$/.test(seed.key)) await draftStore.putTrace(seed.key, seed.trace);
          else await window.ASMDeck.cachePut(seed.key, seed.trace);
        }
      }
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      const filename = cloudDeckTitle.trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '') || '未命名投影片';
      anchor.download = `${/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(filename) ? '_' : ''}${filename}.asmdeck`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    } catch (error) {
      console.error('Failed to export compact deck', error);
      setCloudStatus('error', `無法匯出投影片：${error.message}`);
    } finally { exportDeckBtn.disabled = false; }
  }

  // -----------------------------------------------------------------------------
  // 下載 HTML／PDF
  // 內容由 slide-export.js 組成；動畫投影片擷取嵌入頁目前顯示的那一幀（畫布與程式碼框，不含播放列）。
  // -----------------------------------------------------------------------------
  // 擷取動畫投影片「目前的畫面」，不切換投影片。
  // 不在畫面上的投影片是 display:none，動畫 iframe 沒有版面；未開啟過的甚至還沒載入。
  // 擷取時暫時讓該投影片（與其直列堆疊）以 visibility:hidden 參與排版：使用者看不到，iframe 卻有正常尺寸。
  function algorithmFrameWrapper(frame) {
    const doc = frame && !frame.hidden && frame.getAttribute('src')?.includes('asmEmbed=runtime') ? frame.contentDocument : null;
    const wrapper = doc?.getElementById('canvasWrapper');
    return wrapper && doc.getElementById('arraySvg')?.childElementCount && wrapper.offsetWidth > 0 && wrapper.offsetHeight > 0 ? wrapper : null;
  }

  function layOutHiddenSection(section) {
    const touched = [];
    for (let el = section; el?.matches?.('section'); el = el.parentElement) {
      if (getComputedStyle(el).display !== 'none') continue;
      touched.push([el, el.getAttribute('style')]);
      el.style.setProperty('display', 'block', 'important');
      el.style.setProperty('visibility', 'hidden', 'important');
    }
    return () => touched.forEach(([el, style]) => {
      if (style === null) el.removeAttribute('style'); else el.setAttribute('style', style);
    });
  }

  async function captureAlgorithmSlideImage(slide) {
    if (!window.ASMDomRaster) return null;
    // 尚未編譯、建立中或編譯失敗的動畫還沒有畫面，改用程式碼佔位。
    const animation = slide.animation || {};
    if (!animation.scriptContent && !animation.traceRef && !animation.traceDocument?.frames?.length) return null;
    const frame = algorithmFrameForSlide(slide);
    const section = frame?.closest('section.asm-slide');
    if (!frame || frame.hidden || !section) return null;
    const restore = layOutHiddenSection(section);
    try {
      if (!frame.getAttribute('src')?.includes('asmEmbed=runtime')) {
        // 從未開啟過：在背景載入，載入完成後 asm-embed-ready 會把動畫送進去，畫好時回報 asm-animation-applied。
        const applied = waitForFrameMessage(frame, 'asm-animation-applied', 30000);
        frame.classList.add('is-loading');
        frame.src = 'algorithm.html?asmEmbed=runtime&v=trace-runtime-147' + (isLocalCopy() ? '&localOnly=1' : '');
        await applied;
      }
      let wrapper = null;
      for (const started = Date.now(); !wrapper && Date.now() - started < 10000;) {
        wrapper = algorithmFrameWrapper(frame);
        if (!wrapper) await new Promise(resolve => setTimeout(resolve, 200));
      }
      if (!wrapper) return null;
      // 等嵌入頁依新尺寸重排、畫完這一幀（含程式碼框高亮）。
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 400))));
      const canvas = await window.ASMDomRaster.rasterize(wrapper, { viewport: true, scale: 2, background: '#fbfcfa' });
      return canvas.toDataURL('image/png');
    } finally {
      restore();
    }
  }

  function setDeckDownloadMenuOpen(open) {
    if (!deckDownloadMenu || !downloadDeckBtn) return;
    deckDownloadMenu.hidden = !open;
    downloadDeckBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) deckDownloadMenu.querySelector('button')?.focus();
  }

  async function downloadDeckAs(format) {
    if (!downloadDeckBtn || downloadDeckBtn.getAttribute('aria-busy') === 'true' || !window.ASMSlideExport) return;
    setDeckDownloadMenuOpen(false);
    const label = format === 'pdf' ? 'PDF' : 'HTML';
    const progress = text => { downloadDeckBtn.dataset.progress = text; };
    downloadDeckBtn.setAttribute('aria-busy', 'true');
    progress(`準備 ${label}…`);
    try {
      const options = {
        deck,
        title: cloudDeckTitle,
        captureAnimation: captureAlgorithmSlideImage,
        onProgress(stage, done, total) {
          progress(stage === 'pdf' ? `產生 PDF ${Math.min(done + 1, total)}/${total}` : `整理投影片 ${done + 1}/${total}`);
        }
      };
      const blob = format === 'pdf'
        ? await window.ASMSlideExport.exportPdf(options)
        : await window.ASMSlideExport.exportHtml(options);
      window.ASMSlideExport.download(blob, window.ASMSlideExport.safeFilename(cloudDeckTitle, format === 'pdf' ? 'pdf' : 'html'));
    } catch (error) {
      console.error(`Failed to download deck as ${label}`, error);
      setCloudStatus('error', `無法下載 ${label}：${error.message}`);
    } finally {
      downloadDeckBtn.removeAttribute('aria-busy');
      delete downloadDeckBtn.dataset.progress;
    }
  }

  function bindDeckDownloadMenu() {
    if (!downloadDeckBtn || !deckDownloadMenu) return;
    downloadDeckBtn.addEventListener('click', event => {
      event.stopPropagation();
      if (downloadDeckBtn.getAttribute('aria-busy') === 'true') return;
      setDeckDownloadMenuOpen(deckDownloadMenu.hidden);
    });
    deckDownloadMenu.addEventListener('click', event => {
      event.stopPropagation();
      const item = event.target.closest('[data-download-format]');
      if (item) downloadDeckAs(item.dataset.downloadFormat);
    });
    document.addEventListener('pointerdown', event => {
      if (!deckDownloadMenu.hidden && !event.target.closest('.deck-download')) setDeckDownloadMenuOpen(false);
    }, true);
    document.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || deckDownloadMenu.hidden) return;
      event.preventDefault();
      event.stopPropagation();
      setDeckDownloadMenuOpen(false);
      downloadDeckBtn.focus();
    }, true);
  }

  async function importDeckJsonText(text) {
    const parsed = JSON.parse(text);
    const importedDeck = parsed && parsed.deck ? parsed.deck : parsed;
    const nextDeck = normalizeDeck(window.ASMAnimationRecipe.deck(importedDeck));
    if (!sampleId) await draftStore.saveDeck(DRAFT_KEY, JSON.stringify(nextDeck), traceStore.retainedKeys(),
      { allowMissingTraces: true });
    const previousDeck = deck;
    deck = nextDeck;
    currentH = 0;
    currentV = 0;
    saveDeck();
    if (canRestoreDeckInPlace(previousDeck, deck)) restoreDeckInPlace(previousDeck);
    else renderDeck();
    startProgressiveDeckRebuild({ mode: 'import' });
    compactDeckImages();
  }

  let deckImportInProgress = false;
  async function importDeckJsonFile(file) {
    if (!file || sharedAccess === 'view' || deckImportInProgress) return false;
    deckImportInProgress = true;
    try {
      await window.ASMDeckFileDrop.validate(file);
      if (/\.asmdeck$/i.test(file.name)) {
        const packageData = await window.ASMDeck.decode(file);
        if (packageData.cover) archiveCover = { ...packageData.cover };
        const nextDeck = normalizeDeck(await traceStore.detachDeck(packageData.deck, { upload: canSaveRemoteDeck() }));
        const previousDeck = deck;
        if (!sampleId) await draftStore.saveDeck(DRAFT_KEY, JSON.stringify(nextDeck), traceStore.retainedKeys(),
          { allowMissingTraces: true });
        deck = nextDeck;
        currentH = 0; currentV = 0;
        saveDeck({ cloud: false });
        renderDeck();
        startProgressiveDeckRebuild({ mode: 'import' });
        compactDeckImages();
      } else {
        await importDeckJsonText(await file.text());
      }
      return true;
    } catch (error) {
      console.error('Failed to import deck', error);
      setCloudStatus('error', `匯入失敗：${error.message}`);
      return false;
    } finally { deckImportInProgress = false; if (importDeckInput) importDeckInput.value = ''; }
  }

  // -----------------------------------------------------------------------------
  // 復原、重做與文字編輯交易
  // 一般操作以 deck 快照記錄；Fabric 文字輸入另以短期 checkpoint 合併連續鍵入，避免每個字都占一筆歷史。
  // -----------------------------------------------------------------------------
  function pushHistorySnapshot(snapshot = JSON.stringify(deck)) {
    clearTimeout(pendingHistoryTimer);
    pendingHistoryTimer = null;
    pendingColorHistory = false;
    if (history[historyIndex] === snapshot) return;
    history = history.slice(0, historyIndex + 1);
    historyTextSelections = historyTextSelections.slice(0, historyIndex + 1);
    history.push(snapshot);
    historyTextSelections.push(null);
    if (history.length > MAX_HISTORY) {
      history.shift();
      historyTextSelections.shift();
    }
    historyIndex = history.length - 1;
    rememberEditingTextSelection();
    updateDiagnostics();
  }

  function rememberEditingTextSelection() {
    const canvas = currentFabricCanvas();
    const object = canvas?.getActiveObject();
    const slide = getSlide();
    if (!slide || !object?.isEditing || object.inCompositionMode || historyIndex < 0) return;
    historyTextSelections[historyIndex] = {
      slideId: slide.id,
      objectIndex: canvas.getObjects().indexOf(object),
      start: object.selectionStart,
      end: object.selectionEnd
    };
  }

  function restoreEditingTextHistory(index) {
    const canvas = currentFabricCanvas();
    const object = canvas?.getActiveObject();
    const slide = getSlide();
    if (!slide || !object?.isEditing || object.inCompositionMode) return false;
    const objectIndex = canvas.getObjects().indexOf(object);
    const nextDeck = JSON.parse(history[index]);
    const nextSlide = nextDeck.groups.flatMap(group => group.slides).find(item => item.id === slide.id);
    const savedObject = nextSlide?.canvas?.objects?.[objectIndex];
    if (!savedObject || savedObject.type !== object.type || typeof savedObject.text !== 'string') return false;
    // Only restore in place when the rest of the deck is identical. Other
    // operations (including deleting this text object) use ordinary deck undo.
    const comparison = clone(nextDeck);
    const comparisonSlide = comparison.groups.flatMap(group => group.slides).find(item => item.id === slide.id);
    const currentDeck = JSON.parse(history[historyIndex]);
    const currentSlide = currentDeck.groups.flatMap(group => group.slides).find(item => item.id === slide.id);
    comparisonSlide.canvas.objects[objectIndex] = clone(currentSlide.canvas.objects[objectIndex]);
    // Narration lazily fills an omitted default order without creating history.
    // Compare its effective order, retaining meaningful user ordering changes.
    const effectiveTtsOrder = item => {
      const keys = item.canvas.objects.filter(entry => isTextObject(entry) && !entry.ttsMuted)
        .sort((a, b) => a.top - b.top || a.left - b.left).map(entry => `fabric:${entry.ttsObjectId}`);
      const order = (item.ttsOrder || []).filter((key, position, entries) => keys.includes(key) && entries.indexOf(key) === position);
      keys.forEach(key => { if (!order.includes(key)) order.push(key); });
      return order;
    };
    comparisonSlide.ttsOrder = effectiveTtsOrder(comparisonSlide);
    currentSlide.ttsOrder = effectiveTtsOrder(currentSlide);
    if (JSON.stringify(comparison) !== JSON.stringify(currentDeck)) return false;

    const selection = historyTextSelections[index];
    object.set(clone(savedObject));
    if (object.asmInlineScripts) {
      object.styles = window.ASMInlineScripts.copyStyles(object.asmInlineScriptBaseStyles || {});
    }
    object.initDimensions();
    object.setCoords();
    const length = object._text.length;
    const matchingSelection = selection?.slideId === slide.id && selection.objectIndex === objectIndex;
    object.selectionStart = Math.min(length, matchingSelection ? selection.start : object.selectionStart);
    object.selectionEnd = Math.min(length, matchingSelection ? selection.end : object.selectionEnd);
    object.hiddenTextarea.value = object.text;
    object._updateTextarea();
    object.hiddenTextarea.focus({ preventScroll: true });
    object.dirty = true;
    object.restartCursorIfNeeded();
    canvas.requestRenderAll();
    slide.canvas = clone(nextSlide.canvas);
    historyIndex = index;
    saveDeck({ history: false });
    syncSlideAutoAnimate(slide);
    syncFabricFragmentProxies(slide.id, canvas);
    updateObjectToolbar(object, canvas);
    syncTtsEditor();
    if (object.asmInlineScripts) {
      const restoredText = object.text;
      requestAnimationFrame(() => {
        if (!object.isEditing || object.text !== restoredText) return;
        applyInlineScripts(object, { allowEditing: true });
        object.__asmInlineScriptEditingFormatted = true;
      });
    }
    return true;
  }

  function captureTextEditState(object) {
    return {
      text: object.text,
      styles: clone(object.styles || {}),
      asmInlineScriptBaseStyles: object.asmInlineScripts
        ? clone(object.asmInlineScriptBaseStyles || {})
        : null,
      selectionStart: Number(object.selectionStart) || 0,
      selectionEnd: Number(object.selectionEnd) || 0
    };
  }

  function sameTextEditState(left, right) {
    return !!left && !!right
      && left.text === right.text
      && left.selectionStart === right.selectionStart
      && left.selectionEnd === right.selectionEnd
      && JSON.stringify(left.styles) === JSON.stringify(right.styles)
      && JSON.stringify(left.asmInlineScriptBaseStyles) === JSON.stringify(right.asmInlineScriptBaseStyles);
  }

  function updateTextEditDiagnostics() {
    document.body.dataset.textHistoryIndex = String(textEditSession?.index ?? -1);
    document.body.dataset.textHistoryLength = String(textEditSession?.states.length ?? 0);
  }

  function beginTextEditSession(canvas, slide, object) {
    clearTimeout(textEditSaveTimer);
    textEditSaveTimer = null;
    textEditSession = {
      canvas,
      slideId: slide.id,
      object,
      states: [captureTextEditState(object)],
      index: 0,
      pendingState: null,
      restoring: false,
      beforeInputHandler: null,
      compositionEndHandler: null
    };
    textEditSession.beforeInputHandler = () => {
      const session = textEditSession;
      if (!session || session.object !== object || session.pendingState) return;
      const current = session.states[session.index];
      current.selectionStart = Number(object.selectionStart) || 0;
      current.selectionEnd = Number(object.selectionEnd) || 0;
    };
    object.hiddenTextarea?.addEventListener('beforeinput', textEditSession.beforeInputHandler, true);
    updateTextEditDiagnostics();
  }

  function commitTextEditCheckpoint() {
    const session = textEditSession;
    const state = session?.pendingState;
    if (!session || !state) return false;
    session.pendingState = null;
    if (sameTextEditState(session.states[session.index], state)) return false;
    session.states = session.states.slice(0, session.index + 1);
    session.states.push(state);
    if (session.states.length > MAX_HISTORY) session.states.shift();
    session.index = session.states.length - 1;
    updateTextEditDiagnostics();
    return true;
  }

  function persistTextEditSession() {
    textEditSaveTimer = null;
    if (!textEditSession) return;
    commitTextEditCheckpoint();
    saveDeck({ history: false, cloud: false });
  }

  function scheduleTextEditPersistence() {
    clearTimeout(textEditSaveTimer);
    document.body.dataset.localDeckSave = 'pending';
    textEditSaveTimer = setTimeout(persistTextEditSession, TEXT_EDIT_SAVE_DELAY);
  }

  function recordTextEditChange(object, { schedule = true } = {}) {
    const session = textEditSession;
    if (!session || session.restoring || session.object !== object) return;
    session.pendingState = captureTextEditState(object);
    if (schedule) scheduleTextEditPersistence();
  }

  function applyTextEditState(session, state) {
    const { object, canvas } = session;
    session.restoring = true;
    try {
      object.set({
        text: state.text,
        styles: clone(state.styles || {}),
        asmInlineScriptBaseStyles: state.asmInlineScriptBaseStyles === null
          ? null
          : clone(state.asmInlineScriptBaseStyles)
      });
      object.initDimensions();
      object.setCoords();
      const length = object._text.length;
      object.selectionStart = Math.min(length, state.selectionStart);
      object.selectionEnd = Math.min(length, state.selectionEnd);
      if (object.hiddenTextarea) {
        object.hiddenTextarea.value = object.text;
        object._updateTextarea();
        object.hiddenTextarea.focus({ preventScroll: true });
      }
      object.dirty = true;
      object.restartCursorIfNeeded?.();
      canvas.requestRenderAll();
      const slide = deck.groups.flatMap(group => group.slides).find(item => item.id === session.slideId);
      if (slide) slide.canvas = serializeFabricCanvas(canvas);
      updateObjectToolbar(object, canvas);
    } finally {
      session.restoring = false;
    }
    scheduleTextEditPersistence();
  }

  function restoreTextEditCheckpoint(direction) {
    const session = textEditSession;
    if (!session || !session.object?.isEditing || session.object.inCompositionMode) return false;
    commitTextEditCheckpoint();
    const nextIndex = session.index + direction;
    if (nextIndex < 0 || nextIndex >= session.states.length) return true;
    session.index = nextIndex;
    applyTextEditState(session, session.states[nextIndex]);
    updateTextEditDiagnostics();
    return true;
  }

  function finishTextEditSession({ save = true } = {}) {
    if (!textEditSession) return;
    textEditSession.object.hiddenTextarea?.removeEventListener(
      'beforeinput', textEditSession.beforeInputHandler, true
    );
    if (textEditSession.compositionEndHandler) {
      textEditSession.object.hiddenTextarea?.removeEventListener(
        'compositionend', textEditSession.compositionEndHandler
      );
    }
    clearTimeout(textEditSaveTimer);
    textEditSaveTimer = null;
    commitTextEditCheckpoint();
    if (save) saveDeck();
    textEditSession = null;
    textInputWindowResume = null;
    updateTextEditDiagnostics();
  }

  function rememberTextInputBeforeWindowBlur() {
    const session = textEditSession;
    const object = session?.object;
    const textarea = object?.hiddenTextarea;
    textInputWindowResume = object?.isEditing && textarea && document.activeElement === textarea
      ? { canvas: session.canvas, object }
      : null;
  }

  function restoreTextInputAfterWindowFocus() {
    const resume = textInputWindowResume;
    textInputWindowResume = null;
    if (!resume || !document.body.classList.contains('asm-edit-mode') || isOverviewEditing()) return;
    requestAnimationFrame(() => {
      const { canvas, object } = resume;
      const textarea = object.hiddenTextarea;
      if (!object.isEditing || !textarea?.isConnected || canvas !== currentFabricCanvas()
        || canvas.getActiveObject() !== object) return;
      const active = document.activeElement;
      if (active && active !== document.body && active !== document.documentElement && active !== textarea) return;
      textarea.value = object.text;
      object._updateTextarea();
      textarea.focus({ preventScroll: true });
      object.restartCursorIfNeeded?.();
      refreshEditingTextCursor(object);
      canvas.requestRenderAll();
    });
  }

  function deckSlideStructure(deckState) {
    return deckState.groups.map(group => ({
      id: group.id,
      slides: group.slides.map(slide => ({
        id: slide.id,
        kind: slide.kind || ''
      }))
    }));
  }

  function canRestoreDeckInPlace(previousDeck, nextDeck) {
    return JSON.stringify(deckSlideStructure(previousDeck)) === JSON.stringify(deckSlideStructure(nextDeck));
  }

  function restoreHistory(index) {
    if (index < 0 || index >= history.length) return;
    if (restoreEditingTextHistory(index)) return;
    suppressHistory = true;
    const previousDeck = deck;
    historyIndex = index;
    deck = normalizeDeck(JSON.parse(history[historyIndex]));
    clampPosition();
    saveDeck({ history: false });
    if (canRestoreDeckInPlace(previousDeck, deck)) restoreDeckInPlace(previousDeck);
    else renderDeck();
    suppressHistory = false;
  }

  function undo() {
    commitPendingColorHistory();
    if (restoreTextEditCheckpoint(-1)) return;
    restoreHistory(historyIndex - 1);
  }

  function redo() {
    commitPendingColorHistory();
    if (restoreTextEditCheckpoint(1)) return;
    restoreHistory(historyIndex + 1);
  }

  function getGroup(h = currentH) {
    return deck.groups[h];
  }

  function getSlide(h = currentH, v = currentV) {
    const group = getGroup(h);
    return group && group.slides[Math.min(v, group.slides.length - 1)];
  }

  function currentFabricCanvas() {
    const slide = getSlide();
    return slide && fabricCanvases.get(slide.id);
  }

  // -----------------------------------------------------------------------------
  // 投影片旁白與 TTS 狀態機
  // 從 Fabric 文字與手動台詞建立播放計畫；session/run 狀態保證暫停、換頁或重播後的舊 callback 不再推進。
  // -----------------------------------------------------------------------------
  function applyTtsPronunciations(text) {
    const parsed = window.parseTTSMarkup?.(text);
    return String(parsed ? parsed.speech : text || '')
      .replace(/\[([^\[\]:]+):([^\[\]]+)\]/g, (match, written, spoken) => spoken.trim());
  }

  function splitTtsSpeech(text, sourceOffset = 0) {
    const source = String(text || '');
    const sentencePattern = /[^。！？.!?]+[。！？.!?]?/g;
    const matches = Array.from(source.matchAll(sentencePattern));
    const chunks = [];
    (matches.length ? matches : [{ 0: source, index: 0 }]).forEach(match => {
      const raw = String(match[0] || '');
      const leadingWhitespace = raw.search(/\S/);
      if (leadingWhitespace < 0) return;
      const trailingWhitespace = raw.length - raw.trimEnd().length;
      const sourceStart = sourceOffset + Number(match.index || 0) + leadingWhitespace;
      const sourceEnd = sourceOffset + Number(match.index || 0) + raw.length - trailingWhitespace;
      const spoken = applyTtsPronunciations(raw.trim()).replace(/\s+/g, ' ').trim();
      if (!spoken) return;
      for (let index = 0; index < spoken.length; index += 220) {
        chunks.push({
          text: spoken.slice(index, index + 220),
          sourceStart,
          sourceEnd
        });
      }
    });
    return chunks;
  }

  function parseTtsScript(script) {
    const source = String(script || '');
    const segments = [];
    const sleepPattern = /(?:\{\s*|\[\s*)?sleep\s*:\s*(\d+(?:\.\d+)?)\s*(ms|s)?\s*(?:\}|\])?/gi;
    let cursor = 0;
    let match;
    const appendSpeech = (value, sourceOffset) => {
      splitTtsSpeech(value, sourceOffset).forEach(chunk => segments.push({ type: 'speech', ...chunk }));
    };
    while ((match = sleepPattern.exec(source))) {
      appendSpeech(source.slice(cursor, match.index), cursor);
      const amount = Math.max(0, Number(match[1]) || 0);
      const milliseconds = match[2]?.toLowerCase() === 'ms' ? amount : amount * 1000;
      segments.push({
        type: 'sleep',
        ms: Math.min(300000, milliseconds),
        sourceStart: match.index,
        sourceEnd: match.index + match[0].length
      });
      cursor = match.index + match[0].length;
    }
    appendSpeech(source.slice(cursor), cursor);
    return segments.filter(segment => segment.type !== 'speech' || segment.text);
  }

  function automaticTtsScript(slide) {
    return ttsNarrationEntries(slide)
      .map(entry => entry.autoText)
      .filter(text => String(text || '').trim())
      .join('\n');
  }

  function fabricObjectTtsText(object) {
    if (!object) return '';
    if (typeof object.text === 'string') return object.text;
    const children = Array.isArray(object._objects) ? object._objects : object.objects;
    return Array.isArray(children)
      ? children.map(fabricObjectTtsText).filter(Boolean).join('\n')
      : '';
  }

  function ttsEntryScript(entry) {
    return entry?.source?.ttsScriptMode === 'manual'
      ? String(entry.source.ttsScript || '')
      : String(entry?.autoText || '');
  }

  function ttsNarrationEntries(slide, { includeMuted = false } = {}) {
    if (!slide) return [];
    const entries = [];
    const canvas = fabricCanvases.get(slide.id);
    const fabricObjects = canvas ? canvas.getObjects() : (slide.canvas?.objects || []);
    fabricObjects.forEach(object => {
      const type = String(object?.type || '').toLowerCase();
      if (!object || !type.includes('text')) return;
      const id = object.ttsObjectId || randomId();
      if (object.set) object.set('ttsObjectId', id);
      else object.ttsObjectId = id;
      entries.push({
        key: `fabric:${id}`,
        kind: 'fabric',
        source: object,
        autoText: fabricObjectTtsText(object),
        left: Number(object.left) || 0,
        top: Number(object.top) || 0,
        label: object.ttsCarrier
          ? '空白口述'
          : `文字 ${entries.length + 1}`
      });
    });

    if (includeMuted) return entries.sort((a, b) => a.top - b.top || a.left - b.left);

    const audibleEntries = entries.filter(entry => entry.source.ttsMuted !== true);
    const byKey = new Map(audibleEntries.map(entry => [entry.key, entry]));
    const defaultOrder = [...audibleEntries]
      .sort((a, b) => a.top - b.top || a.left - b.left)
      .map(entry => entry.key);
    const requestedOrder = Array.isArray(slide.ttsOrder) ? slide.ttsOrder : [];
    const order = requestedOrder.filter((key, index) => byKey.has(key) && requestedOrder.indexOf(key) === index);
    defaultOrder.forEach(key => {
      if (!order.includes(key)) order.push(key);
    });
    slide.ttsOrder = order;
    return order.map(key => byKey.get(key)).filter(Boolean);
  }

  function buildTtsNarrationPlan(slide) {
    const sourceParts = [];
    const segments = [];
    let sourceCursor = 0;
    ttsNarrationEntries(slide).forEach(entry => {
      const script = ttsEntryScript(entry);
      if (!script.trim()) return;
      script.split(/\r?\n/).forEach((line, lineIndex) => {
        const lineStart = sourceCursor;
        sourceParts.push(line);
        sourceCursor += line.length;
        const lineEnd = sourceCursor;
        parseTtsScript(line).forEach(segment => {
          segments.push({
            ...segment,
            sourceStart: lineStart,
            sourceEnd: lineEnd,
            objectKey: entry.key,
            objectKind: entry.kind,
            lineIndex
          });
        });
        sourceParts.push('\n');
        sourceCursor += 1;
      });
    });
    if (sourceParts[sourceParts.length - 1] === '\n') sourceParts.pop();
    return { sourceText: sourceParts.join(''), segments };
  }

  function narrationForSlide(slide) {
    return buildTtsNarrationPlan(slide).sourceText;
  }

  function updateTtsDiagnostics(slide) {
    const segments = buildTtsNarrationPlan(slide).segments;
    document.body.dataset.ttsSource = ttsNarrationEntries(slide)
      .some(entry => entry.source.ttsScriptMode === 'manual') ? 'object-manual' : 'object-auto';
    document.body.dataset.ttsSegmentTypes = segments.map(segment => segment.type).join(',');
    document.body.dataset.ttsSpeechPreview = segments
      .filter(segment => segment.type === 'speech')
      .map(segment => segment.text)
      .join(' | ')
      .slice(0, 240);
    document.body.dataset.ttsSleepMs = segments
      .filter(segment => segment.type === 'sleep')
      .map(segment => String(segment.ms))
      .join(',');
  }

  function syncTtsSettingsControls() {
    deck.ttsSettings = normalizeTtsSettings(deck.ttsSettings);
    const { rate, volume } = deck.ttsSettings;
    if (ttsRateInput && ttsRateInput.value !== String(rate)) ttsRateInput.value = String(rate);
    if (ttsVolumeInput && ttsVolumeInput.value !== String(volume)) ttsVolumeInput.value = String(volume);
    if (ttsRateValue) ttsRateValue.textContent = `${rate.toFixed(1)}x`;
    if (ttsVolumeValue) ttsVolumeValue.textContent = `${Math.round(volume * 100)}%`;
  }

  function updateTtsSettingsFromControls({ history = false } = {}) {
    deck.ttsSettings = normalizeTtsSettings({
      rate: ttsRateInput?.value,
      volume: ttsVolumeInput?.value
    });
    syncTtsSettingsControls();
    broadcastAnimationTtsRate(deck.ttsSettings.rate);
    if (sharedAccess !== 'view') saveDeck({ history });
  }

  function syncTtsEditor() {
    const slide = getSlide();
    if (!slide) return;
    renderTtsObjectOrder(slide);
    if (ttsScriptSource) {
      ttsScriptSource.textContent = `${ttsNarrationEntries(slide).length} 個文字物件`;
    }
    updateTtsDiagnostics(slide);
    syncTtsSettingsControls();
    syncTtsPlaybackTextMode();
    syncTtsObjectEditor();
  }

  function ttsThumbnailText(entry) {
    const script = ttsEntryScript(entry);
    const visibleText = String(entry.autoText || '').trim();
    return (visibleText || script.trim() || '空白口述').slice(0, 90);
  }

  function renderTtsObjectOrder(slide = getSlide()) {
    if (!ttsObjectOrderList || !slide) return;
    const fragment = document.createDocumentFragment();
    ttsNarrationEntries(slide).forEach(entry => {
      const item = document.createElement('div');
      item.className = 'tts-object-item';
      item.dataset.ttsObjectKey = entry.key;
      item.dataset.ttsObjectKind = entry.kind;
      item.setAttribute('role', 'listitem');
      item.draggable = false;
      item.classList.toggle('is-expanded', expandedTtsObjectKey === entry.key);
      item.classList.toggle('is-reading', ttsPlayback.currentObjectKey === entry.key);

      item.title = '拖曳調整朗讀順序';

      const thumbnail = document.createElement('div');
      thumbnail.className = 'tts-object-thumbnail';
      thumbnail.classList.toggle('is-empty', !String(entry.autoText || '').trim());
      thumbnail.textContent = ttsThumbnailText(entry);

      item.append(thumbnail);
      fragment.appendChild(item);
    });
    ttsObjectOrderList.replaceChildren(fragment);
  }

  function setTtsEntryScript(objectKey, script, mode = 'manual') {
    const slide = getSlide();
    const entry = ttsNarrationEntries(slide, { includeMuted: true }).find(item => item.key === objectKey);
    if (!slide || !entry || sharedAccess === 'view') return;
    const values = {
      ttsScript: String(script || ''),
      ttsScriptMode: mode === 'auto' ? 'auto' : 'manual'
    };
    if (entry.source.set) entry.source.set(values);
    else Object.assign(entry.source, values);
    if (entry.kind === 'fabric') {
      const canvas = fabricCanvases.get(slide.id);
      if (canvas) slide.canvas = serializeFabricCanvas(canvas);
    }
    saveDeck({ history: false });
    scheduleHistorySnapshot();
    updateTtsDiagnostics(slide);
  }

  function setTtsEntryMuted(objectKey, muted) {
    const slide = getSlide();
    const entry = ttsNarrationEntries(slide, { includeMuted: true }).find(item => item.key === objectKey);
    if (!slide || !entry || sharedAccess === 'view') return;
    const currentOrder = Array.isArray(slide.ttsOrder) ? [...slide.ttsOrder] : [];
    const muting = Boolean(muted);
    const values = {
      ttsMuted: muting,
      ttsMutedOrderIndex: muting
        ? Math.max(0, currentOrder.indexOf(objectKey))
        : null
    };
    if (muting) {
      slide.ttsOrder = currentOrder.filter(key => key !== objectKey);
    } else {
      const restoredOrder = currentOrder.filter(key => key !== objectKey);
      const restoreIndex = Math.min(
        restoredOrder.length,
        Math.max(0, Number(entry.source.ttsMutedOrderIndex) || 0)
      );
      restoredOrder.splice(restoreIndex, 0, objectKey);
      slide.ttsOrder = restoredOrder;
    }
    if (entry.source.set) entry.source.set(values);
    else Object.assign(entry.source, values);
    const canvas = fabricCanvases.get(slide.id);
    if (canvas) slide.canvas = serializeFabricCanvas(canvas);
    saveDeck();
    syncTtsEditor();
  }

  function selectTtsEntry(objectKey) {
    const slide = getSlide();
    const entry = ttsNarrationEntries(slide).find(item => item.key === objectKey);
    if (!entry || !document.body.classList.contains('asm-edit-mode')) return;
    const canvas = fabricCanvases.get(slide.id);
    if (!canvas || !canvas.getObjects().includes(entry.source)) return;
    selectedWidgetId = null;
    canvas.setActiveObject(entry.source);
    canvas.requestRenderAll();
    updateObjectToolbar(entry.source, canvas);
  }

  function reorderTtsObject(sourceKey, targetKey, after) {
    const slide = getSlide();
    if (!slide || !sourceKey || !targetKey || sourceKey === targetKey || sharedAccess === 'view') return;
    const order = ttsNarrationEntries(slide).map(entry => entry.key).filter(key => key !== sourceKey);
    const targetIndex = order.indexOf(targetKey);
    if (targetIndex < 0) return;
    order.splice(targetIndex + (after ? 1 : 0), 0, sourceKey);
    slide.ttsOrder = order;
    saveDeck();
    renderTtsObjectOrder(slide);
  }

  function clearTtsSortIndicators() {
    ttsObjectOrderList?.querySelectorAll('.is-dragging, .is-drop-before, .is-drop-after').forEach(item => {
      item.classList.remove('is-dragging', 'is-drop-before', 'is-drop-after');
    });
  }

  function addTtsCarrier() {
    const slide = getSlide();
    const canvas = currentFabricCanvas();
    const Fabric = f();
    const TextClass = Fabric?.Textbox || Fabric?.IText || Fabric?.Text;
    if (!slide || !canvas || !TextClass || sharedAccess === 'view') return;
    const object = new TextClass('', {
      left: SLIDE_W / 2 - 160,
      top: SLIDE_H / 2 - 24,
      width: 320,
      fontSize: 28,
      fontFamily: DEFAULT_FONT_FAMILY,
      fill: '#1f282d',
      styles: {},
      asmTextWidthMode: 'fixed',
      ttsCarrier: true,
      ttsScriptMode: 'manual',
      ttsScript: ''
    });
    configureObject(object);
    object.set({ layerIndex: nextUnifiedLayerIndex(slide, canvas) });
    canvas.add(object);
    canvas.setActiveObject(object);
    canvas.requestRenderAll();
    syncCurrentSlideCanvas();
    syncUnifiedLayerStyles(slide, canvas);
    openSelectedTextTts();
  }

  function ttsPanelIsExpanded() {
    return ttsTransport?.dataset.expanded === 'true';
  }

  function showOnlyTtsSidebar() {
    if (!document.body.classList.contains('asm-edit-mode')) {
      if (ttsTransport) { document.body.appendChild(ttsTransport); ttsTransport.hidden = false; }
      return;
    }
    defaultToolPanel.hidden = true;
    if (overviewSidebarPanel) overviewSidebarPanel.hidden = true;
    latexEditorPanel.hidden = true;
    if (videoEditorPanel) videoEditorPanel.hidden = true;
    codeEditorPanel.hidden = true;
    if (structureEditorPanel) structureEditorPanel.hidden = true;
    if (tableEditorPanel) tableEditorPanel.hidden = true;
    setStructureEditorActive(false);
    hideAnimationEditor();
    if (ttsTransport) ttsTransport.hidden = false;
  }

  function restoreSelectedObjectSidebar() {
    const canvas = currentFabricCanvas();
    const active = canvas?.getActiveObject();
    if (selectedWidgetId) showWidgetEditor(selectedWidgetId);
    else if (active && active.type !== 'activeSelection') showFabricObjectEditor(active);
    else showDefaultPanel();
  }

  function closeTtsObjectEditor() {
    if (!expandedTtsObjectKey && (!ttsObjectEditorPopover || ttsObjectEditorPopover.hidden)) return;
    expandedTtsObjectKey = null;
    if (ttsObjectEditorPopover) ttsObjectEditorPopover.hidden = true;
    if (objectToolbar?.dataset.baseTop) objectToolbar.style.top = `${Number(objectToolbar.dataset.baseTop)}px`;
    renderTtsObjectOrder();
  }

  function positionTtsObjectEditor() {
    if (!ttsObjectEditorPopover || ttsObjectEditorPopover.hidden || !objectToolbar || objectToolbar.hidden) return;
    const toolbarRect = objectToolbar.getBoundingClientRect();
    const editorWidth = toolbarRect.width;
    ttsObjectEditorPopover.style.width = `${editorWidth}px`;
    const editorHeight = ttsObjectEditorPopover.offsetHeight || 150;
    const left = Math.min(window.innerWidth - editorWidth - 8, Math.max(8, toolbarRect.left));
    const baseToolbarTop = Number(objectToolbar.dataset.baseTop || toolbarRect.top);
    let top = baseToolbarTop - editorHeight - 6;
    let toolbarTop = baseToolbarTop;
    if (top < 8) {
      top = 8;
      toolbarTop = top + editorHeight + 6;
    }
    objectToolbar.style.top = `${toolbarTop}px`;
    ttsObjectEditorPopover.style.left = `${left}px`;
    ttsObjectEditorPopover.style.top = `${top}px`;
  }

  function syncTtsObjectEditor() {
    if (!ttsObjectEditorPopover || ttsObjectEditorPopover.hidden || !expandedTtsObjectKey) return;
    const entry = ttsNarrationEntries(getSlide(), { includeMuted: true }).find(item => item.key === expandedTtsObjectKey);
    if (!entry || entry.kind !== 'fabric' || !isTextObject(entry.source)) {
      closeTtsObjectEditor();
      return;
    }
    const script = ttsEntryScript(entry);
    if (ttsObjectEditorTitle) ttsObjectEditorTitle.textContent = entry.source.ttsCarrier ? '空白口述 TTS' : `${entry.label} TTS`;
    if (ttsObjectEditorMode) {
      ttsObjectEditorMode.textContent = entry.source.ttsScriptMode === 'manual' ? '自訂台詞' : '跟隨物件文字';
    }
    if (ttsObjectScriptInput && document.activeElement !== ttsObjectScriptInput) ttsObjectScriptInput.value = script;
    if (ttsObjectScriptInput) ttsObjectScriptInput.readOnly = sharedAccess === 'view';
    if (ttsObjectMuteBtn) {
      const muted = entry.source.ttsMuted === true;
      ttsObjectMuteBtn.classList.toggle('is-active', muted);
      ttsObjectMuteBtn.setAttribute('aria-pressed', String(muted));
      ttsObjectMuteBtn.setAttribute('aria-label', muted ? '恢復朗讀這個 TTS' : '不念這個 TTS');
      ttsObjectMuteBtn.title = muted ? '恢復朗讀這個 TTS' : '不念這個 TTS';
      ttsObjectMuteBtn.disabled = sharedAccess === 'view';
    }
    if (ttsObjectResetBtn) ttsObjectResetBtn.disabled = sharedAccess === 'view' || entry.source.ttsScriptMode !== 'manual';
    positionTtsObjectEditor();
  }

  function openSelectedTextTts() {
    const canvas = currentFabricCanvas();
    const object = canvas?.getActiveObject();
    if (!object || object.type === 'activeSelection' || !isTextObject(object)) return;
    if (!object.ttsObjectId) object.set('ttsObjectId', randomId());
    expandedTtsObjectKey = `fabric:${object.ttsObjectId}`;
    if (ttsObjectEditorPopover) ttsObjectEditorPopover.hidden = false;
    renderTtsObjectOrder();
    syncTtsObjectEditor();
    requestAnimationFrame(() => {
      positionTtsObjectEditor();
      ttsObjectScriptInput?.focus();
    });
  }

  function setTtsPanelExpanded(expanded) {
    const isExpanded = Boolean(expanded);
    if (ttsTransport) ttsTransport.dataset.expanded = String(isExpanded);
    if (ttsPanelToggleBtn) {
      ttsPanelToggleBtn.classList.toggle('is-active', isExpanded);
      ttsPanelToggleBtn.setAttribute('aria-pressed', String(isExpanded));
    }
    const viewerToggle = ttsPanelToggleBtn;
    viewerToggle?.setAttribute('aria-expanded', String(isExpanded));
    viewerToggle?.setAttribute('aria-label', isExpanded ? '收合 TTS 控制' : '展開 TTS 控制');
    if (!isExpanded) {
      if (ttsTransport) ttsTransport.hidden = true;
      stopTtsPlayback();
      restoreSelectedObjectSidebar();
      return;
    }
    showOnlyTtsSidebar();
    if (isExpanded) {
      syncTtsSettingsControls();
      syncTtsEditor();
      syncTtsPlaybackTextMode();
    }
  }

  function clearTtsFabricHighlights() {
    const canvases = new Set();
    ttsPlayback.fabricHighlights.forEach(highlight => {
      const { object, characters, canvas } = highlight;
      if (!object) return;
      object.styles = object.styles || {};
      characters.forEach(character => {
        const lineStyles = object.styles[character.lineIndex] || (object.styles[character.lineIndex] = {});
        const style = lineStyles[character.charIndex] || (lineStyles[character.charIndex] = {});
        if (character.hadBackground) style.textBackgroundColor = character.background;
        else delete style.textBackgroundColor;
        if (!character.hadStyle && !Object.keys(style).length) delete lineStyles[character.charIndex];
        if (!Object.keys(lineStyles).length) delete object.styles[character.lineIndex];
      });
      object.dirty = true;
      if (canvas) canvases.add(canvas);
    });
    ttsPlayback.fabricHighlights = [];
    ttsPlayback.widgetHighlights.forEach(element => {
      element?.classList?.remove('tts-reading-object');
      element?.style?.removeProperty('--tts-line-top');
      element?.style?.removeProperty('--tts-line-height');
    });
    ttsPlayback.widgetHighlights = [];
    document.body.dataset.ttsCanvasHighlight = 'none';
    canvases.forEach(canvas => canvas.requestRenderAll());
  }

  function highlightFabricTextRange(object, start, end, canvas) {
    if (!object?.setSelectionStyles || !object?.get2DCursorLocation) return false;
    const from = Math.max(0, Math.min(object.text.length, Math.floor(start)));
    const to = Math.max(from, Math.min(object.text.length, Math.ceil(end)));
    if (to <= from) return false;
    const characters = [];
    for (let index = from; index < to; index += 1) {
      const location = object.get2DCursorLocation(index, true);
      const lineIndex = Number(location?.lineIndex) || 0;
      const charIndex = Number(location?.charIndex) || 0;
      const style = object.styles?.[lineIndex]?.[charIndex];
      characters.push({
        lineIndex,
        charIndex,
        hadStyle: Boolean(style),
        hadBackground: Boolean(style && Object.prototype.hasOwnProperty.call(style, 'textBackgroundColor')),
        background: style?.textBackgroundColor
      });
    }
    object.setSelectionStyles({ textBackgroundColor: '#d8dcdd' }, from, to);
    object.dirty = true;
    ttsPlayback.fabricHighlights.push({ object, characters, canvas });
    canvas?.requestRenderAll();
    return true;
  }

  function ttsTextLineRange(text, requestedLine) {
    const source = String(text || '');
    const lines = source.split('\n');
    if (!source || !lines.length) return null;
    const lineIndex = Math.max(0, Math.min(lines.length - 1, Number(requestedLine) || 0));
    let start = 0;
    for (let index = 0; index < lineIndex; index += 1) start += lines[index].length + 1;
    return { start, end: start + lines[lineIndex].length, lineIndex };
  }

  function highlightTtsOnSlide(segment) {
    clearTtsFabricHighlights();
    if (segment?.type !== 'speech') return;
    const slide = getSlide();
    const canvas = slide && fabricCanvases.get(slide.id);
    if (!slide) return;
    const entry = ttsNarrationEntries(slide).find(item => item.key === segment.objectKey);
    if (!entry) return;
    let highlighted = false;
    if (entry.kind === 'fabric' && canvas && typeof entry.source.text === 'string') {
      const range = ttsTextLineRange(entry.source.text, segment.lineIndex);
      if (range && range.end > range.start) {
        highlighted = highlightFabricTextRange(entry.source, range.start, range.end, canvas);
      }
    } else if (entry.kind === 'widget') {
      const element = document.querySelector(`.slide-widget[data-widget-id="${CSS.escape(entry.source.id)}"]`);
      if (element) {
        const lineHeight = Math.max(18, (Number(entry.source.fontSize) || 18) * 1.42);
        element.style.setProperty('--tts-line-top', `${Math.max(0, Number(segment.lineIndex) || 0) * lineHeight}px`);
        element.style.setProperty('--tts-line-height', `${lineHeight}px`);
        element.classList.add('tts-reading-object');
        ttsPlayback.widgetHighlights.push(element);
        highlighted = true;
      }
    }
    document.body.dataset.ttsCanvasHighlight = highlighted ? 'active' : 'none';
  }

  function renderTtsPlaybackText() {
    if (!ttsScriptPlaybackText) return;
    const source = String(ttsPlayback.sourceText || '');
    const start = Math.max(0, Math.min(source.length, ttsPlayback.highlightStart));
    const end = Math.max(start, Math.min(source.length, ttsPlayback.highlightEnd));
    if (!source || end <= start) {
      ttsScriptPlaybackText.textContent = source || '沒有台詞';
      return;
    }
    const mark = document.createElement('mark');
    mark.textContent = source.slice(start, end);
    ttsScriptPlaybackText.replaceChildren(
      document.createTextNode(source.slice(0, start)),
      mark,
      document.createTextNode(source.slice(end))
    );
    requestAnimationFrame(() => {
      ttsScriptPlaybackText.scrollTop = Math.max(0, mark.offsetTop - 7);
      ttsScriptPlaybackText.scrollLeft = Math.max(0, mark.offsetLeft - 9);
    });
  }

  function syncTtsPlaybackTextMode() {
    if (!ttsScriptPlaybackText) return;
    const showingPlayback = ttsPlayback.active && ttsPlayback.slideId === getSlide()?.id;
    ttsScriptPlaybackText.hidden = !showingPlayback;
    if (showingPlayback) renderTtsPlaybackText();
  }

  function highlightTtsSegment(segment) {
    ttsPlayback.highlightStart = Number.isFinite(segment?.sourceStart) ? segment.sourceStart : -1;
    ttsPlayback.highlightEnd = Number.isFinite(segment?.sourceEnd) ? segment.sourceEnd : -1;
    ttsPlayback.currentObjectKey = segment?.objectKey || null;
    ttsObjectOrderList?.querySelectorAll('.tts-object-item').forEach(item => {
      item.classList.toggle('is-reading', item.dataset.ttsObjectKey === ttsPlayback.currentObjectKey);
    });
    renderTtsPlaybackText();
    highlightTtsOnSlide(segment);
  }

  function setTtsStatus(text, state = 'idle') {
    if (ttsPlaybackStatus) ttsPlaybackStatus.textContent = text;
    if (ttsTransport) ttsTransport.dataset.state = state;
    document.body.dataset.ttsPlaybackState = state;
    if (ttsPlayPauseBtn) {
      const label = !ttsPlayback.active
        ? '播放台詞'
        : (ttsPlayback.paused ? '繼續播放' : '暫停播放');
      ttsPlayPauseBtn.title = label;
      ttsPlayPauseBtn.setAttribute('aria-label', label);
    }
    if (ttsStopBtn) ttsStopBtn.disabled = !ttsPlayback.active;
  }

  function clearTtsSleepTimer() {
    if (ttsPlayback.sleepTimer) clearTimeout(ttsPlayback.sleepTimer);
    ttsPlayback.sleepTimer = null;
    ttsPlayback.sleepEndsAt = 0;
  }

  function cancelTtsEngine() {
    ttsPlayback.session += 1;
    clearTtsFabricHighlights();
    clearTtsSleepTimer();
    ttsPlayback.sleepRemaining = 0;
    ttsPlayback.utterance = null;
    window.ASMVoiceTTS?.cancelCurrent?.();
    if (window.speechSynthesis) {
      window.speechSynthesis.cancel();
      window.speechSynthesis.resume();
    }
  }

  // 暫停／繼續目前這一句：個人聲音是音檔，瀏覽器語音是 SpeechSynthesis，兩者都要處理。
  function pauseTtsEngine() {
    if (typeof window.pauseSpeak === 'function') window.pauseSpeak();
    else window.speechSynthesis?.pause();
  }

  function resumeTtsEngine() {
    if (typeof window.resumeSpeak === 'function') window.resumeSpeak();
    else window.speechSynthesis?.resume();
  }

  // ─── 個人聲音：優先順序與預先生成 ───────────────────────────────────────────
  // 排序：這頁目前這句 → 這頁後面的句子 → 下一頁（預先生成全部時是後面所有頁）→ 這頁前面的句子
  // → 上一頁（全部時往前所有頁，越近越先）。換頁、跳句或開始播放都會重排。
  let ttsPregenAll = false;
  let ttsPrefetchTimer = 0;
  let ttsPregenProgressTimer = 0;

  function ttsDeckOrder() {
    const order = [];
    (deck.groups || []).forEach((group, h) => (group.slides || []).forEach((slide, v) => order.push({ h, v, slide })));
    return order;
  }

  function animationFrameById(slideId) {
    return Array.from(document.querySelectorAll('.algorithm-slide-frame'))
      .find(frame => frame.dataset.slideId === slideId) || null;
  }

  function animationNarration(slideId) {
    try { return animationFrameById(slideId)?.contentWindow?.ASMAnimationNarration || null; } catch { return null; }
  }

  // 動畫頁的台詞：動畫已載入就問它；沒載入時用任何一個已載入動畫的 renderer 算投影片裡存的 trace。
  function animationSlideSpeechTexts(slide) {
    const live = animationNarration(slide.id);
    if (live) { try { return live.speechTexts() || []; } catch { /* 下面再試 */ } }
    const traceDocument = slide.animation?.traceDocument;
    if (!traceDocument?.frames?.length) return [];
    for (const frame of document.querySelectorAll('.algorithm-slide-frame')) {
      let speechLines = null;
      try { speechLines = frame.contentWindow?.ASMTraceRenderers?.frameSpeechLines; } catch { continue; }
      if (typeof speechLines !== 'function') continue;
      const texts = [];
      traceDocument.frames.forEach(traceFrame => { try { texts.push(...(speechLines(traceDocument, traceFrame) || [])); } catch {} });
      return texts;
    }
    return [];
  }

  function slideSpeechTexts(slide) {
    if (!slide) return [];
    if (slide.kind === 'algorithm-animation') return animationSlideSpeechTexts(slide);
    try {
      return buildTtsNarrationPlan(slide).segments.filter(segment => segment.type === 'speech').map(segment => segment.text);
    } catch { return []; }
  }

  function ttsPriorityTexts({ all = ttsPregenAll } = {}) {
    const order = ttsDeckOrder();
    const index = order.findIndex(entry => entry.h === currentH && entry.v === currentV);
    if (index < 0) return [];
    const current = order[index].slide;
    const texts = [];
    let earlier = [];
    if (current.kind !== 'algorithm-animation' && ttsPlayback.active && ttsPlayback.slideId === current.id) {
      const speech = ttsPlayback.segments
        .map((segment, segmentIndex) => ({ segment, segmentIndex }))
        .filter(item => item.segment.type === 'speech');
      speech.forEach(item => (item.segmentIndex >= ttsPlayback.segmentIndex ? texts : earlier).push(item.segment.text));
    } else {
      texts.push(...slideSpeechTexts(current));
    }
    const after = all ? order.slice(index + 1) : order.slice(index + 1, index + 2);
    after.forEach(entry => texts.push(...slideSpeechTexts(entry.slide)));
    texts.push(...earlier);
    const before = all ? order.slice(0, index).reverse() : order.slice(Math.max(0, index - 1), index);
    before.forEach(entry => texts.push(...slideSpeechTexts(entry.slide)));
    return texts;
  }

  // 只有打開語音講解面板、正在播放或按了預先生成全部時才排程，平常編輯不佔顯示卡。
  function scheduleTtsPrefetch() {
    clearTimeout(ttsPrefetchTimer);
    ttsPrefetchTimer = setTimeout(() => {
      const voiceTts = window.ASMVoiceTTS;
      if (!voiceTts?.isActive?.()) return;
      if (!ttsPregenAll && !ttsPlayback.active && !ttsPanelIsExpanded()) return;
      voiceTts.prefetch(ttsPriorityTexts(), { channel: 'slides' });
    }, 120);
  }

  function setTtsPregenAll(enabled) {
    ttsPregenAll = !!enabled;
    if (ttsPregenBtn) ttsPregenBtn.textContent = ttsPregenAll ? '停止預先生成' : '預先生成全部語音';
    scheduleTtsPrefetch();
    updateTtsPregenProgress();
  }

  function updateTtsPregenProgress() {
    clearTimeout(ttsPregenProgressTimer);
    ttsPregenProgressTimer = setTimeout(async () => {
      const voiceTts = window.ASMVoiceTTS;
      if (!ttsPregenStatus || !voiceTts) return;
      if (!voiceTts.isActive?.()) { ttsPregenStatus.textContent = ''; return; }
      const { ready, total } = await voiceTts.countReady(ttsPriorityTexts({ all: true })).catch(() => ({ ready: 0, total: 0 }));
      if (!total) ttsPregenStatus.textContent = '沒有台詞';
      else if (ready >= total) {
        ttsPregenStatus.textContent = `全部生成完成（${total} 句）`;
        if (ttsPregenAll) setTtsPregenAll(false);
      } else ttsPregenStatus.textContent = ttsPregenAll ? `生成中 ${ready} / ${total} 句` : `已生成 ${ready} / ${total} 句`;
    }, 150);
  }

  function stopTtsPlayback(status = '待機') {
    pauseCurrentAnimationTts();
    ttsPlayback.animationSlideId = null;
    cancelTtsEngine();
    ttsPlayback.active = false;
    ttsPlayback.paused = false;
    ttsPlayback.slideId = null;
    ttsPlayback.segments = [];
    ttsPlayback.segmentIndex = 0;
    ttsPlayback.sourceText = '';
    ttsPlayback.highlightStart = -1;
    ttsPlayback.highlightEnd = -1;
    ttsPlayback.currentObjectKey = null;
    ttsObjectOrderList?.querySelectorAll('.tts-object-item.is-reading').forEach(item => item.classList.remove('is-reading'));
    setTtsStatus(status, status === '播放完成' ? 'complete' : 'idle');
    syncTtsPlaybackTextMode();
  }

  function preferredTtsVoice() {
    const profile = window.getAlgoShowMakerTTSProfile?.();
    if (profile?.voice) return profile.voice;
    if (typeof window.pickBestTTSVoice === 'function') {
      return window.pickBestTTSVoice({
        lang: 'zh-TW',
        preferredVoiceRegex: /(Microsoft).*(Natural|Neural).*(Chinese|Taiwan|zh[-_]?TW)/i
      });
    }
    const voices = (window.speechSynthesis?.getVoices?.() || []).filter(voice => (
      String(voice.name || '').trim().toLowerCase()
        !== 'microsoft hanhan - chinese (traditional, taiwan)'
    ));
    const naturalVoice = /(Microsoft).*(Natural|Neural).*(Chinese|Taiwan|zh[-_]?TW)/i;
    return voices.find(voice => /^zh[-_]TW$/i.test(voice.lang || '')
        && naturalVoice.test(voice.name || '')
        && voice.localService === false)
      || voices.find(voice => naturalVoice.test(voice.name || '') && voice.localService === false)
      || voices.find(voice => /^zh/i.test(voice.lang || '') && voice.localService === false)
      || voices.find(voice => /^zh[-_]TW$/i.test(voice.lang || ''))
      || voices.find(voice => /^zh/i.test(voice.lang || ''))
      || voices.find(voice => voice.default)
      || voices[0]
      || null;
  }

  function nextTtsSlidePosition() {
    const group = getGroup(currentH);
    if (group && currentV + 1 < group.slides.length) return { h: currentH, v: currentV + 1 };
    if (currentH + 1 < deck.groups.length) return { h: currentH + 1, v: 0 };
    return null;
  }

  function advanceTtsSlide(session) {
    if (!ttsPlayback.active || ttsPlayback.paused || session !== ttsPlayback.session) return;
    const next = nextTtsSlidePosition();
    if (!next) {
      stopTtsPlayback('播放完成');
      return;
    }
    setTtsStatus('下一頁', 'playing');
    if (reveal) reveal.slide(next.h, next.v);
  }

  function startTtsSleep(session) {
    if (!ttsPlayback.active || ttsPlayback.paused || session !== ttsPlayback.session) return;
    const duration = Math.max(0, ttsPlayback.sleepRemaining);
    highlightTtsSegment(ttsPlayback.segments[ttsPlayback.segmentIndex]);
    ttsPlayback.sleepEndsAt = Date.now() + duration;
    setTtsStatus(`等待 ${Math.round(duration / 100) / 10} 秒`, 'waiting');
    ttsPlayback.sleepTimer = setTimeout(() => {
      if (!ttsPlayback.active || ttsPlayback.paused || session !== ttsPlayback.session) return;
      clearTtsSleepTimer();
      ttsPlayback.sleepRemaining = 0;
      ttsPlayback.segmentIndex += 1;
      runTtsSegment(session);
    }, duration);
  }

  function runTtsSegment(session) {
    if (!ttsPlayback.active || ttsPlayback.paused || session !== ttsPlayback.session) return;
    const segment = ttsPlayback.segments[ttsPlayback.segmentIndex];
    if (!segment) {
      advanceTtsSlide(session);
      return;
    }
    if (segment.type === 'sleep') {
      ttsPlayback.sleepRemaining = segment.ms;
      startTtsSleep(session);
      return;
    }

    highlightTtsSegment(segment);
    const settings = normalizeTtsSettings(deck.ttsSettings);
    const finishSegment = () => {
      if (!ttsPlayback.active || session !== ttsPlayback.session) return;
      ttsPlayback.utterance = null;
      ttsPlayback.segmentIndex += 1;
      runTtsSegment(session);
    };
    const failSegment = event => {
      if (!ttsPlayback.active || session !== ttsPlayback.session) return;
      if (event.error === 'canceled' || event.error === 'interrupted') return;
      finishSegment();
    };
    setTtsStatus('朗讀中', 'playing');
    if (typeof window.speakText === 'function') {
      ttsPlayback.utterance = { pending: true };
      Promise.resolve(window.speakText(segment.text, {
        lang: 'zh-TW',
        rate: settings.rate,
        pitch: 1,
        volume: settings.volume,
        interrupt: false,
        requireUserGesture: false,
        onstart: () => {
          if (ttsPlayback.active && !ttsPlayback.paused && session === ttsPlayback.session) setTtsStatus('朗讀中', 'playing');
        },
        onpending: () => {
          if (ttsPlayback.active && !ttsPlayback.paused && session === ttsPlayback.session) setTtsStatus('產生語音中…', 'waiting');
        },
        onend: finishSegment,
        onerror: failSegment
      })).then(utterance => {
        if (!ttsPlayback.active || session !== ttsPlayback.session) return;
        if (!utterance) {
          finishSegment();
          return;
        }
        ttsPlayback.utterance = utterance;
        if (ttsPlayback.paused) pauseTtsEngine();
      }).catch(failSegment);
      return;
    }

    const utterance = new SpeechSynthesisUtterance(segment.text);
    const voice = preferredTtsVoice();
    if (voice) utterance.voice = voice;
    utterance.lang = voice?.lang || 'zh-TW';
    utterance.rate = settings.rate;
    utterance.pitch = 1;
    utterance.volume = settings.volume;
    utterance.onend = finishSegment;
    utterance.onerror = failSegment;
    ttsPlayback.utterance = utterance;
    window.speechSynthesis.speak(utterance);
  }

  // 自動播放到動畫頁：打開動畫的語音、語速跟投影片一樣，從頭（或目前位置）播放；
  // 動畫播完才換下一頁，停在 stop 幀就接著播。
  async function playAnimationSlideTts(slide, session) {
    setTtsStatus('播放動畫', 'playing');
    const stale = () => !ttsPlayback.active || ttsPlayback.paused || session !== ttsPlayback.session;
    let narration = null;
    for (let waited = 0; waited < 20000 && !stale(); waited += 250) {
      narration = animationNarration(slide.id);
      const frame = animationFrameById(slide.id);
      if (narration && frame && !frame.classList.contains('is-loading')) break;
      narration = null;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (stale()) return;
    if (!narration) { advanceTtsSlide(session); return; }
    try {
      narration.setTtsEnabled(true);
      narration.setRate(normalizeTtsSettings(deck.ttsSettings).rate);
      if (narration.atEnd()) narration.restart();
      narration.play();
    } catch {
      advanceTtsSlide(session);
    }
  }

  function handleAnimationPlayback(frame, data) {
    const slideId = frame?.dataset.slideId;
    if (!slideId || !ttsPlayback.active || ttsPlayback.paused || ttsPlayback.animationSlideId !== slideId) return;
    if (getSlide()?.id !== slideId || data.playing) return;
    const session = ttsPlayback.session;
    setTimeout(() => {
      if (!ttsPlayback.active || ttsPlayback.paused || session !== ttsPlayback.session) return;
      const narration = animationNarration(slideId);
      if (!narration || narration.isPlaying()) return;
      if (narration.atEnd()) advanceTtsSlide(session);
      else narration.play();
    }, 400);
  }

  function pauseCurrentAnimationTts() {
    if (!ttsPlayback.animationSlideId) return;
    try { animationNarration(ttsPlayback.animationSlideId)?.pause(); } catch {}
  }

  function broadcastAnimationTtsRate(rate) {
    document.querySelectorAll('.algorithm-slide-frame').forEach(frame => {
      try { frame.contentWindow?.ASMAnimationNarration?.setRate(rate); } catch {}
    });
  }

  // 點左邊的語音方塊：TTS 進度跳到那一塊，從那裡往下念（暫停中就停在那裡，按播放從那裡開始）。
  function jumpTtsToEntry(objectKey) {
    const slide = getSlide();
    if (!slide || slide.kind === 'algorithm-animation') return;
    const plan = buildTtsNarrationPlan(slide);
    const index = plan.segments.findIndex(segment => segment.objectKey === objectKey);
    if (index < 0) return;
    const keepPlaying = ttsPlayback.active && !ttsPlayback.paused && ttsPlayback.slideId === slide.id;
    cancelTtsEngine();
    clearTtsSleepTimer();
    ttsPlayback.sleepRemaining = 0;
    ttsPlayback.utterance = null;
    ttsPlayback.active = true;
    ttsPlayback.paused = !keepPlaying;
    ttsPlayback.slideId = slide.id;
    ttsPlayback.animationSlideId = null;
    ttsPlayback.sourceText = plan.sourceText;
    ttsPlayback.segments = plan.segments;
    ttsPlayback.segmentIndex = index;
    highlightTtsSegment(plan.segments[index]);
    syncTtsPlaybackTextMode();
    if (keepPlaying) runTtsSegment(ttsPlayback.session);
    else setTtsStatus('已暫停', 'paused');
    scheduleTtsPrefetch();
  }

  function loadCurrentSlideTts({ autoplay = true } = {}) {
    const browserSpeech = !!window.speechSynthesis && typeof window.SpeechSynthesisUtterance === 'function';
    if (!browserSpeech && !window.ASMVoiceTTS?.isActive?.()) {
      stopTtsPlayback('無法使用');
      return;
    }
    cancelTtsEngine();
    const slide = getSlide();
    const plan = buildTtsNarrationPlan(slide);
    ttsPlayback.active = true;
    ttsPlayback.paused = !autoplay;
    ttsPlayback.slideId = slide?.id || null;
    ttsPlayback.sourceText = plan.sourceText;
    ttsPlayback.segments = plan.segments;
    ttsPlayback.segmentIndex = 0;
    ttsPlayback.highlightStart = -1;
    ttsPlayback.highlightEnd = -1;
    ttsPlayback.currentObjectKey = null;
    syncTtsPlaybackTextMode();
    const session = ttsPlayback.session;
    if (slide?.kind === 'algorithm-animation') {
      ttsPlayback.animationSlideId = slide.id;
      if (!autoplay) { setTtsStatus('已暫停', 'paused'); return; }
      playAnimationSlideTts(slide, session);
      scheduleTtsPrefetch();
      return;
    }
    ttsPlayback.animationSlideId = null;
    if (!autoplay) {
      setTtsStatus('已暫停', 'paused');
      return;
    }
    if (!ttsPlayback.segments.length) {
      setTtsStatus('沒有台詞', 'playing');
      setTimeout(() => advanceTtsSlide(session), 80);
      return;
    }
    runTtsSegment(session);
    scheduleTtsPrefetch();
  }

  async function startTtsPlayback() {
    if (ttsVoiceLoading) return;
    ttsVoiceLoading = true;
    setTtsStatus('載入語音', 'idle');
    try {
      if (typeof window.waitForTTSVoices === 'function') await window.waitForTTSVoices();
    } finally {
      ttsVoiceLoading = false;
    }
    loadCurrentSlideTts({ autoplay: true });
  }

  function handleTtsPlayPause() {
    if (ttsPlayback.active) toggleTtsPause();
    else startTtsPlayback();
  }

  function toggleTtsPause() {
    if (!ttsPlayback.active) return;
    if (ttsPlayback.animationSlideId && ttsPlayback.animationSlideId === getSlide()?.id) {
      ttsPlayback.paused = !ttsPlayback.paused;
      if (ttsPlayback.paused) {
        pauseCurrentAnimationTts();
        setTtsStatus('已暫停', 'paused');
      } else {
        playAnimationSlideTts(getSlide(), ttsPlayback.session);
      }
      return;
    }
    if (!ttsPlayback.paused) {
      ttsPlayback.paused = true;
      if (ttsPlayback.sleepTimer) {
        ttsPlayback.sleepRemaining = Math.max(1, ttsPlayback.sleepEndsAt - Date.now());
        clearTtsSleepTimer();
      } else if (ttsPlayback.utterance) {
        pauseTtsEngine();
      }
      setTtsStatus('已暫停', 'paused');
      return;
    }

    ttsPlayback.paused = false;
    const session = ttsPlayback.session;
    if (ttsPlayback.sleepRemaining > 0) startTtsSleep(session);
    else if (ttsPlayback.utterance) {
      resumeTtsEngine();
      setTtsStatus('朗讀中', 'playing');
    } else {
      runTtsSegment(session);
    }
  }

  // 瀏覽器 TTS／自訂 TTS：跟設定視窗是同一個選項。選自訂但還沒有聲音時打開設定建立。
  function syncTtsEngineChoice() {
    const voiceTts = window.ASMVoiceTTS;
    const engine = voiceTts?.getEngine?.() || 'browser';
    if (ttsEngineBrowser) ttsEngineBrowser.checked = engine !== 'custom';
    if (ttsEngineCustom) {
      ttsEngineCustom.checked = engine === 'custom';
      const unsupported = voiceTts && voiceTts.isSupported && !voiceTts.isSupported();
      ttsEngineCustom.disabled = !!unsupported;
      ttsEngineCustom.parentElement.title = unsupported ? '此電腦不支援 WebGPU' : '';
    }
    if (ttsPregen) ttsPregen.hidden = !voiceTts?.isActive?.();
    updateTtsPregenProgress();
  }

  function changeTtsEngine(event) {
    const voiceTts = window.ASMVoiceTTS;
    if (!voiceTts?.setEngine) return;
    voiceTts.setEngine(event.target.value);
    if (event.target.value === 'custom' && !voiceTts.hasVoice?.()) window.ASMSettings?.open?.('voice');
  }

  function initTtsVoiceStatus() {
    const voiceTts = window.ASMVoiceTTS;
    if (!voiceTts) return;
    voiceTts.ready?.then(syncTtsEngineChoice).catch(() => {});
    ttsEngineBrowser?.addEventListener('change', changeTtsEngine);
    ttsEngineCustom?.addEventListener('change', changeTtsEngine);
    ttsPregenBtn?.addEventListener('click', () => setTtsPregenAll(!ttsPregenAll));
    voiceTts.onEngineChange?.(() => {
      if (!voiceTts.isActive?.()) setTtsPregenAll(false);
      syncTtsEngineChoice();
      scheduleTtsPrefetch();
    });
    voiceTts.onClip?.(() => updateTtsPregenProgress());
    // 設定視窗關閉後重新讀取一次（可能建立或刪除了聲音）。
    window.addEventListener('asm-settings-closed', () => {
      voiceTts.reload?.().then(() => { syncTtsEngineChoice(); scheduleTtsPrefetch(); }).catch(() => {});
    });
    voiceTts.onStatus?.(status => {
      if (!ttsPlayback.active || ttsPlayback.paused) return;
      if (status.state === 'downloading' || status.state === 'loading') setTtsStatus(status.detail || '載入語音模型…', 'waiting');
    });
  }

  function handleTtsSlideChanged() {
    syncTtsEditor();
    scheduleTtsPrefetch();
    if (ttsPanelIsExpanded() || ttsPregenAll) updateTtsPregenProgress();
    if (!ttsPlayback.active) return;
    loadCurrentSlideTts({ autoplay: !ttsPlayback.paused });
  }

  function isOverviewEditing() {
    return customOverviewOpen || !!(reveal && reveal.isOverview && reveal.isOverview());
  }

  function isRevealEditOverviewActive() {
    return !!(
      reveal
      && reveal.isOverview
      && reveal.isOverview()
      && document.body.classList.contains('asm-edit-mode')
      && !customOverviewOpen
    );
  }

  // -----------------------------------------------------------------------------
  // 投影片、Fabric 與 widget schema 正規化
  // 舊版箭頭、Unicode 樣式與結構資料都在此邊界遷移，後續渲染可以只處理一致格式。
  // -----------------------------------------------------------------------------
  function normalizeCanvasJson(canvasJson) {
    return {
      version: canvasJson && canvasJson.version,
      objects: ((canvasJson && canvasJson.objects) || []).map(obj => {
        if (!obj || typeof obj.type !== 'string') return obj;
        const normalizedObject = obj.asmShapeType === 'arrow' && obj.type.toLowerCase() === 'path'
          ? migrateLegacyArrowJson(obj)
          : obj;
        const type = normalizedObject.type.toLowerCase();
        const ttsFields = {
          ttsObjectId: normalizedObject.ttsObjectId || randomId(),
          ...normalizeTtsObjectFields(normalizedObject)
        };
        const legacyText = type.includes('text') && type !== 'textbox' && f()?.Textbox;
        const result = sanitizeFabricTextBaseline({
          ...normalizedObject,
          ...ttsFields,
          ...(legacyText ? {
            type: 'textbox',
            width: Number.isFinite(normalizedObject.width) ? Math.max(40, normalizedObject.width) : 360
          } : {}),
          textBaseline: normalizeTextBaselineValue(normalizedObject.textBaseline)
        });
        if (type.includes('text') && typeof result.text === 'string' && result.asmGraphemeVersion !== 2) {
          result.styles = migrateFabricStylesToUnicodeGraphemes(result.text, result.styles);
          if (result.asmInlineScriptBaseStyles) {
            result.asmInlineScriptBaseStyles = migrateFabricStylesToUnicodeGraphemes(
              result.text, result.asmInlineScriptBaseStyles
            );
          }
        }
        if (type.includes('text')) {
          result.asmGraphemeVersion = 2;
          // Decks saved before inline scripts existed have no preference to
          // migrate. Treat those text objects like newly created text while
          // preserving an explicit opt-out from the A₂ toolbar button.
          if (typeof result.asmInlineScripts !== 'boolean') result.asmInlineScripts = true;
        }
        if (result.asmInlineScripts && typeof result.text === 'string') {
          result.asmInlineScriptBaseStyles = normalizeFabricTextStyles(
            result.asmInlineScriptBaseStyles || result.styles
          );
          result.styles = window.ASMInlineScripts.format(
            result.text, result.asmInlineScriptBaseStyles, result.fontSize
          );
        }
        return result;
      })
    };
  }

  function migrateLegacyArrowJson(obj) {
    const width = Math.max(24, (Number(obj.width) || 192) * Math.abs(Number(obj.scaleX) || 1));
    const height = Math.max(0, (Number(obj.height) || 40) * Math.abs(Number(obj.scaleY) || 1));
    const originX = obj.originX || 'left';
    const originY = obj.originY || 'top';
    const originFactorX = originX === 'center' ? 0.5 : (originX === 'right' ? 1 : 0);
    const originFactorY = originY === 'center' ? 0.5 : (originY === 'bottom' ? 1 : 0);
    const angle = Number(obj.angle) || 0;
    const radians = angle * Math.PI / 180;
    const centerOffsetX = (0.5 - originFactorX) * width;
    const centerOffsetY = (0.5 - originFactorY) * height;
    const centerX = (Number(obj.left) || 0) + centerOffsetX * Math.cos(radians) - centerOffsetY * Math.sin(radians);
    const centerY = (Number(obj.top) || 0) + centerOffsetX * Math.sin(radians) + centerOffsetY * Math.cos(radians);
    const rest = { ...obj };
    delete rest.path;
    delete rest.pathOffset;
    return {
      ...rest,
      type: 'line',
      left: centerX,
      top: centerY,
      width,
      height: 0,
      x1: -width / 2,
      y1: 0,
      x2: width / 2,
      y2: 0,
      originX: 'center',
      originY: 'center',
      scaleX: 1,
      scaleY: 1,
      fill: null,
      arrowHeadSize: Number.isFinite(Number(obj.arrowHeadSize)) ? Number(obj.arrowHeadSize) : 24,
      arrowHeadStyle: obj.arrowHeadStyle || 'open'
    };
  }

  function normalizeTextBaselineValue(value) {
    return value === 'alphabetical' ? 'alphabetic' : value;
  }

  function normalizeFabricTextStyles(styles) {
    if (!styles || typeof styles !== 'object') return {};
    const entries = Array.isArray(styles) ? styles.entries() : Object.entries(styles);
    const normalized = {};
    for (const [lineIndex, lineStyles] of entries) {
      if (!lineStyles || typeof lineStyles !== 'object') continue;
      const styleEntries = Array.isArray(lineStyles) ? lineStyles.entries() : Object.entries(lineStyles);
      const normalizedLine = {};
      for (const [characterIndex, style] of styleEntries) {
        if (!style || typeof style !== 'object' || !/^\d+$/.test(String(characterIndex))) continue;
        normalizedLine[characterIndex] = {
          ...style,
          textBaseline: normalizeTextBaselineValue(style.textBaseline)
        };
        if (!normalizedLine[characterIndex].textBaseline) delete normalizedLine[characterIndex].textBaseline;
      }
      if (Object.keys(normalizedLine).length) normalized[lineIndex] = normalizedLine;
    }
    return normalized;
  }

  function fabricTextStylesNeedNormalization(styles) {
    if (!styles || typeof styles !== 'object') return false;
    if (Array.isArray(styles)) return true;
    for (const [lineIndex, lineStyles] of Object.entries(styles)) {
      if (!/^\d+$/.test(lineIndex) || !lineStyles || typeof lineStyles !== 'object'
        || Array.isArray(lineStyles) || !Object.keys(lineStyles).length) return true;
      for (const [characterIndex, style] of Object.entries(lineStyles)) {
        if (!/^\d+$/.test(characterIndex) || !style || typeof style !== 'object'
          || style.textBaseline === 'alphabetical') return true;
      }
    }
    return false;
  }

  function sanitizeFabricTextBaseline(target) {
    if (!target) return target;
    if (target.textBaseline === 'alphabetical') {
      if (target.set) target.set('textBaseline', 'alphabetic');
      else target.textBaseline = 'alphabetic';
    }
    const textLike = typeof target.text === 'string' || String(target.type || '').toLowerCase().includes('text');
    if (textLike && fabricTextStylesNeedNormalization(target.styles)) {
      const styles = normalizeFabricTextStyles(target.styles);
      if (target.set) target.set('styles', styles);
      else target.styles = styles;
    }
    return target;
  }

  function normalizeAnimationSettings(source = {}) {
    return {
      transitionId: typeof source.transitionId === 'string' ? source.transitionId : '',
      fragmentEnabled: source.fragmentEnabled === true,
      fragmentStyle: FRAGMENT_STYLE_CLASSES.includes(source.fragmentStyle) ? source.fragmentStyle : '',
      fragmentIndex: Number.isFinite(Number(source.fragmentIndex)) && source.fragmentIndex !== ''
        ? Math.max(0, Math.round(Number(source.fragmentIndex)))
        : null
    };
  }

  function serializeFabricCanvas(canvas) {
    return withAbsoluteFabricSelection(canvas, () => {
      const highlightedOnCanvas = ttsPlayback.fabricHighlights.some(highlight => highlight.canvas === canvas);
      const activeSegment = highlightedOnCanvas ? ttsPlayback.segments[ttsPlayback.segmentIndex] : null;
      if (highlightedOnCanvas) clearTtsFabricHighlights();
      try {
        const sourceObjects = canvas.getObjects();
        sourceObjects.forEach(sanitizeFabricTextBaseline);
        const serialized = canvas.toJSON(FABRIC_CUSTOM_PROPS);
        serialized.objects = (serialized.objects || []).map((obj, index) => {
          const source = sourceObjects[index];
          const textLike = typeof source?.text === 'string' || String(source?.type || obj?.type || '').toLowerCase().includes('text');
          const normalized = {
            ...sanitizeFabricTextBaseline(obj),
            visible: true
          };
          if (textLike) {
            normalized.asmGraphemeVersion = 2;
            normalized.styles = normalizeFabricTextStyles(source?.styles || obj?.styles);
            if (source?.asmInlineScripts) {
              const baseStyles = normalizeFabricTextStyles(source.asmInlineScriptBaseStyles || {});
              normalized.asmInlineScriptBaseStyles = baseStyles;
              normalized.styles = window.ASMInlineScripts.format(source.text, baseStyles, source.fontSize);
            }
          }
          return normalized;
        });
        return serialized;
      } finally {
        if (highlightedOnCanvas && ttsPlayback.active && activeSegment) highlightTtsOnSlide(activeSegment);
      }
    });
  }

  function withAbsoluteFabricSelection(canvas, operation) {
    const active = canvas?.getActiveObject?.();
    const objects = active?.type === 'activeSelection' ? canvas.getActiveObjects().slice() : [];
    if (!canvas || objects.length < 2) return operation();

    canvas.__asmSerializingSelection = true;
    canvas.discardActiveObject();
    try {
      return operation();
    } finally {
      const Fabric = f();
      if (Fabric.ActiveSelection && objects.every(obj => canvas.getObjects().includes(obj))) {
        const selection = new Fabric.ActiveSelection(objects, { canvas });
        configureSelectionControls(selection);
        canvas.setActiveObject(selection);
      }
      canvas.__asmSerializingSelection = false;
      canvas.requestRenderAll();
    }
  }

  function normalizeAlgorithmAnimation(animation = {}) {
    return window.ASMAlgorithmAnimation.normalize(animation);
  }

  function normalizeSlide(slide = {}) {
    const id = slide.id || randomId();
    const canvas = normalizeCanvasJson(slide.canvas);
    const legacyScript = typeof slide.ttsScript === 'string' ? slide.ttsScript : '';
    let legacyCarrierKey = null;
    if (legacyScript.trim() && !(canvas.objects || []).some(object => object.ttsCarrier && object.ttsScriptMode === 'manual')) {
      const ttsObjectId = randomId();
      canvas.objects.push({
        type: 'textbox',
        left: 120,
        top: 620,
        width: 360,
        text: '',
        fill: '#1f282d',
        fontSize: 28,
        fontFamily: DEFAULT_FONT_FAMILY,
        styles: {},
        ttsObjectId,
        ttsScript: legacyScript,
        ttsScriptMode: 'manual',
        ttsCarrier: true
      });
      legacyCarrierKey = `fabric:${ttsObjectId}`;
    }
    const existingOrder = Array.isArray(slide.ttsOrder) ? slide.ttsOrder.filter(key => typeof key === 'string') : [];
    const normalized = {
      ...slide,
      id,
      ttsScript: '',
      ttsOrder: legacyCarrierKey ? [legacyCarrierKey, ...existingOrder] : existingOrder,
      canvas,
      widgets: normalizeWidgets(slide.widgets)
    };
    if (slide.kind === 'algorithm-animation') {
      normalized.kind = 'algorithm-animation';
      normalized.animation = normalizeAlgorithmAnimation(slide.animation);
    }
    return normalized;
  }

  function constrainedStructureSize(widget) {
    const measured = window.AlgoStructureRenderer?.getNaturalSize(widget) || {
      width: Number(widget.w) || 320,
      height: Number(widget.h) || 160
    };
    const width = Math.max(40, Number(measured.width) || 40);
    const height = Math.max(40, Number(measured.height) || 40);
    const scale = Math.min(1, 760 / width, 460 / height);
    return {
      width: Math.max(40, Math.round(width * scale)),
      height: Math.max(40, Math.round(height * scale))
    };
  }

  function legacyTreeData(content) {
    const values = String(content || '')
      .split(/[\s,]+/)
      .map(value => value.trim())
      .filter(Boolean);
    const present = values.map(value => !/^(null|nil|#|_)$/i.test(value));
    const nodes = values.flatMap((value, index) => present[index]
      ? [{ id: `node-${index}`, value: String(value) }]
      : []);
    if (!nodes.length) nodes.push({ id: 'node-0', value: '0' });
    const nodeIds = new Set(nodes.map(node => node.id));
    const rootId = nodes[0].id;
    const edges = [];
    nodes.forEach(node => {
      const index = Number(node.id.slice(5));
      if (!Number.isInteger(index) || index === 0) return;
      const parentIndex = Math.floor((index - 1) / 2);
      const parentId = `node-${parentIndex}`;
      edges.push({
        from: nodeIds.has(parentId) ? parentId : rootId,
        to: node.id,
        slot: index % 2 ? 'left' : 'right',
        order: index
      });
    });
    return { rootId, nodes, edges };
  }

  function normalizeTreeData(treeData, content) {
    if (!treeData || !Array.isArray(treeData.nodes) || !treeData.nodes.length) return legacyTreeData(content);
    const seen = new Set();
    const nodes = treeData.nodes.flatMap((node, index) => {
      const id = String(node?.id || `node-${index}`);
      if (seen.has(id)) return [];
      seen.add(id);
      return [{ id, value: String(node?.value ?? '') }];
    });
    if (!nodes.length) return legacyTreeData(content);
    const ids = new Set(nodes.map(node => node.id));
    const rootId = ids.has(String(treeData.rootId)) ? String(treeData.rootId) : nodes[0].id;
    const edgeKeys = new Set();
    const parentedNodes = new Set();
    const edges = (Array.isArray(treeData.edges) ? treeData.edges : []).flatMap((edge, index) => {
      const from = String(edge?.from || '');
      const to = String(edge?.to || '');
      const key = `${from}>${to}`;
      if (!ids.has(from) || !ids.has(to) || from === to || edgeKeys.has(key) || parentedNodes.has(to) || to === rootId) return [];
      edgeKeys.add(key);
      parentedNodes.add(to);
      return [{
        from,
        to,
        slot: typeof edge.slot === 'string' ? edge.slot : 'child',
        order: Number.isFinite(Number(edge.order)) ? Number(edge.order) : index
      }];
    });
    return { rootId, nodes, edges };
  }

  function linearStructureValues(content) {
    return String(content || '')
      .split(/[\s,]+/)
      .map(value => value.trim())
      .filter(Boolean);
  }

  function segmentDomainLength(widget, values = linearStructureValues(widget?.content)) {
    return window.AlgoStructureRenderer?.segmentDomainLength
      ? window.AlgoStructureRenderer.segmentDomainLength(widget, values.length)
      : Math.max(1, Math.ceil((Math.max(1, values.length) + 1) / 2));
  }

  function normalizeSegmentValues(values, domainLength) {
    if (window.AlgoStructureRenderer?.normalizeSegmentValues) {
      return window.AlgoStructureRenderer.normalizeSegmentValues(values, domainLength);
    }
    return values.slice();
  }

  const STRUCTURE_CELL_STYLE_TYPES = new Set(['highlight', 'focus', 'point', 'mark', 'background', 'annotation']);

  function normalizeStructureCellStyles(source) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return {};
    const normalized = {};
    Object.entries(source).forEach(([key, styles]) => {
      if (!/^\d+$/.test(key) || !styles || typeof styles !== 'object' || Array.isArray(styles)) return;
      const entry = {};
      Object.entries(styles).forEach(([type, color]) => {
        if (STRUCTURE_CELL_STYLE_TYPES.has(type) && typeof color === 'string' && color.trim()) {
          entry[type] = color.slice(0, 80);
        }
      });
      if (Object.keys(entry).length) normalized[String(Number(key))] = entry;
    });
    return normalized;
  }

  function unicodeGraphemes(text) {
    if (window.ASMInlineScripts?.segmentGraphemes) {
      return window.ASMInlineScripts.segmentGraphemes(text);
    }
    return Array.from(String(text || ''));
  }

  function migrateFabricStylesToUnicodeGraphemes(text, styles) {
    const normalized = normalizeFabricTextStyles(styles);
    const lines = String(text || '').split('\n');
    const migrated = {};
    Object.entries(normalized).forEach(([lineIndex, lineStyles]) => {
      const line = lines[Number(lineIndex)] || '';
      const oldCharacters = Array.from(line);
      const graphemes = unicodeGraphemes(line);
      if (oldCharacters.length === graphemes.length) {
        migrated[lineIndex] = lineStyles;
        return;
      }
      const graphemeStarts = [];
      let offset = 0;
      graphemes.forEach(grapheme => {
        graphemeStarts.push(offset);
        offset += grapheme.length;
      });
      const migratedLine = {};
      let oldOffset = 0;
      oldCharacters.forEach((character, oldIndex) => {
        const style = lineStyles[oldIndex];
        if (style) {
          let nextIndex = graphemeStarts.findIndex((start, index) => (
            oldOffset >= start && oldOffset < start + graphemes[index].length
          ));
          if (nextIndex < 0) nextIndex = Math.max(0, graphemes.length - 1);
          migratedLine[nextIndex] = { ...(migratedLine[nextIndex] || {}), ...style };
        }
        oldOffset += character.length;
      });
      if (Object.keys(migratedLine).length) migrated[lineIndex] = migratedLine;
    });
    return migrated;
  }

  function structureCellStyleColor(widget, index, type, binding) {
    return widget?.cellStyles?.[String(index)]?.[type]
      || widget?.[binding.field]
      || binding.fallback
      || '#333333';
  }

  function patchStructureCellStyle(widget, index, type, color) {
    const cellStyles = normalizeStructureCellStyles(widget?.cellStyles);
    const key = String(index);
    const entry = { ...(cellStyles[key] || {}) };
    if (color) entry[type] = color;
    else delete entry[type];
    if (Object.keys(entry).length) cellStyles[key] = entry;
    else delete cellStyles[key];
    return cellStyles;
  }

  function matrixStructureRows(content) {
    const rows = String(content || '')
      .split(/\r?\n|;/)
      .map(row => row.split(',').map(value => value.trim()));
    return rows.some(row => row.some(value => value !== '')) ? rows : [['']];
  }

  function matrixStructureContent(rows) {
    return rows.map(row => row.join(', ')).join('\n');
  }

  function normalizeTableData(value, fallbackContent = '') {
    const source = Array.isArray(value) && value.length
      ? value
      : matrixStructureRows(fallbackContent);
    const rows = source.slice(0, 20).map(row => (
      Array.isArray(row) ? row : [row]
    ).slice(0, 12).map(cell => String(cell ?? '').slice(0, 500)));
    const columnCount = Math.max(1, ...rows.map(row => row.length));
    if (!rows.length) rows.push(['']);
    rows.forEach(row => { while (row.length < columnCount) row.push(''); });
    return rows;
  }

  function tableContentSummary(rows) {
    return rows.map(row => row.join(' | ')).join('\n');
  }

  function resizeTableData(widget, rowCount, columnCount) {
    const rows = normalizeTableData(widget?.tableData, widget?.content);
    const targetRows = Math.max(1, Math.min(20, Math.round(Number(rowCount) || rows.length)));
    const targetColumns = Math.max(1, Math.min(12, Math.round(Number(columnCount) || rows[0]?.length || 1)));
    while (rows.length < targetRows) rows.push(Array(targetColumns).fill(''));
    rows.length = targetRows;
    rows.forEach(row => {
      while (row.length < targetColumns) row.push('');
      row.length = targetColumns;
    });
    return rows;
  }

  function treeContentSummary(treeData) {
    return treeData.nodes.map(node => node.value).join(', ');
  }

  // Widgets written by a newer version must survive this version untouched:
  // keep every field, show an inert placeholder, and only normalize geometry.
  function normalizeUnsupportedWidget(widget, index) {
    return {
      ...widget,
      id: widget.id || randomId(),
      x: Number.isFinite(widget.x) ? widget.x : 160,
      y: Number.isFinite(widget.y) ? widget.y : 160,
      w: Number.isFinite(widget.w) ? widget.w : 320,
      h: Number.isFinite(widget.h) ? widget.h : 180,
      angle: Number.isFinite(widget.angle) ? widget.angle : 0,
      skewX: Number.isFinite(widget.skewX) ? widget.skewX : 0,
      layerIndex: Number.isFinite(Number(widget.layerIndex)) ? Number(widget.layerIndex) : WIDGET_LAYER_ABOVE_BASE + index,
      ...normalizeAnimationSettings(widget)
    };
  }

  function isUnsupportedWidget(widget) {
    return !!widget && typeof widget.type === 'string' && !!widget.type && !KNOWN_WIDGET_TYPES.has(widget.type);
  }

  function normalizeWidgets(widgets) {
    return Array.isArray(widgets) ? widgets.map((widget, index) => {
      if (isUnsupportedWidget(widget)) return normalizeUnsupportedWidget(widget, index);
      const legacyTable = widget.type === 'table'
        || (widget.type === 'structure' && widget.structureMode === 'table');
      const type = legacyTable
        ? 'table'
        : widget.type === 'code'
        ? 'code'
        : widget.type === 'video'
        ? 'video'
        : (widget.type === 'structure' ? 'structure' : 'latex');
      const videoAspect = type === 'video' && widget.aspect === '9:16' ? '9:16' : '16:9';
      const defaultWidth = type === 'code' ? 560 : (isCellGridType(type) ? 640
        : (type === 'video' ? window.ASMSlideVideo.DEFAULT_SIZE[videoAspect].w : 320));
      const defaultHeight = type === 'code' ? 220 : (isCellGridType(type) ? 300
        : (type === 'video' ? window.ASMSlideVideo.DEFAULT_SIZE[videoAspect].h : 96));
      const defaultFontSize = type === 'code' ? 21 : (isCellGridType(type) ? 18 : 34);
      const normalized = {
        id: widget.id || randomId(),
        type,
        x: Number.isFinite(widget.x) ? widget.x : 160,
        y: Number.isFinite(widget.y) ? widget.y : 160,
        w: Number.isFinite(widget.w) ? widget.w : defaultWidth,
        h: Number.isFinite(widget.h) ? widget.h : defaultHeight,
        angle: Number.isFinite(widget.angle) ? widget.angle : 0,
        skewX: Number.isFinite(widget.skewX) ? widget.skewX : 0,
        language: typeof widget.language === 'string' ? widget.language : 'cpp',
        fontSize: Number.isFinite(widget.fontSize) ? widget.fontSize : defaultFontSize,
        focusLines: typeof widget.focusLines === 'string' ? widget.focusLines : '',
        showLineNumbers: widget.showLineNumbers === true,
        scale: Number.isFinite(widget.scale) ? widget.scale : 1,
        manualSize: widget.manualSize === true,
        layerIndex: Number.isFinite(Number(widget.layerIndex)) ? Number(widget.layerIndex) : WIDGET_LAYER_ABOVE_BASE + index,
        content: typeof widget.content === 'string' ? widget.content : '',
        ...normalizeTtsObjectFields(widget),
        ...normalizeAnimationSettings(widget)
      };
      if (type === 'latex') {
        normalized.cropX = Number.isFinite(widget.cropX) ? widget.cropX : 0;
        normalized.cropY = Number.isFinite(widget.cropY) ? widget.cropY : 0;
      }
      if (type === 'video') {
        // content is regenerated as the readable fallback older builds show.
        Object.assign(normalized, window.ASMSlideVideo.normalizeFields(widget));
        normalized.manualSize = true;
      }
      if (isCellGridType(type)) {
        Object.assign(normalized, {
          structureScaleX: Number.isFinite(widget.structureScaleX) && widget.structureScaleX > 0 ? widget.structureScaleX : undefined,
          structureScaleY: Number.isFinite(widget.structureScaleY) && widget.structureScaleY > 0 ? widget.structureScaleY : undefined,
          structureMode: type === 'table'
            ? 'table'
            : (STRUCTURE_MODES.includes(widget.structureMode) ? widget.structureMode : 'normal'),
          indexMode: Number.isFinite(Number(widget.indexMode)) ? Math.max(0, Math.min(4, Number(widget.indexMode))) : 0,
          indexBase: Number(widget.indexBase) === 1 ? 1 : 0,
          itemsPerRow: Number.isFinite(Number(widget.itemsPerRow)) ? Math.max(0, Number(widget.itemsPerRow)) : 0,
          gap: Number.isFinite(Number(widget.gap)) ? Math.max(0, Number(widget.gap)) : 0,
          cellSize: Number.isFinite(Number(widget.cellSize)) ? Math.max(18, Number(widget.cellSize)) : 58,
          baseFill: widget.baseFill || '#f8fbfa',
          borderColor: widget.borderColor || '#344247',
          textColor: widget.textColor || '#1f282d',
          lineColor: widget.lineColor || '#66767b',
          highlightColor: widget.highlightColor || structureStyleDefaults(widget).highlight,
          focusColor: widget.focusColor || structureStyleDefaults(widget).focus,
          pointColor: widget.pointColor || structureStyleDefaults(widget).point,
          markColor: widget.markColor || structureStyleDefaults(widget).mark,
          backgroundColor: widget.backgroundColor || structureStyleDefaults(widget).background,
          frameBackgroundEnabled: widget.frameBackgroundEnabled !== false,
          frameBackgroundColor: !widget.frameBackgroundColor || widget.frameBackgroundColor === '#d1e6ac'
            ? DEFAULT_STRUCTURE_FRAME_BACKGROUND
            : widget.frameBackgroundColor,
          treeLayout: ({
            top_down: 'slots',
            left_right: 'slots',
            binary: 'slots',
            radial: 'compact'
          })[widget.treeLayout] || (
            ['compact', 'levelorder', 'slots', 'inorder', 'preorder', 'postorder'].includes(widget.treeLayout)
              ? widget.treeLayout
              : 'compact'
          ),
          treeHorizontal: widget.treeHorizontal === true || widget.treeLayout === 'left_right',
          treeArrowColor: (Number(widget.treeRendererVersion) || 0) < 3 && widget.treeArrowColor === '#ff3a3a'
            ? '#333333'
            : (widget.treeArrowColor || '#333333'),
          treeRendererVersion: 3,
          structureFrameVersion: Number(widget.structureFrameVersion) || 0,
          annotationIndices: typeof widget.annotationIndices === 'string' ? widget.annotationIndices : '',
          annotationColor: widget.annotationColor || '#000000',
          annotationText: typeof widget.annotationText === 'string' ? widget.annotationText.slice(0, 80) : '',
          annotationLabels: Object.fromEntries(Object.entries(widget.annotationLabels || {}).filter(([key, value]) => /^\d+$/.test(key) && typeof value === 'string').map(([key, value]) => [key, value.slice(0, 80)])),
          cellStyles: normalizeStructureCellStyles(widget.cellStyles),
          highlightIndices: typeof widget.highlightIndices === 'string' ? widget.highlightIndices : '',
          focusIndices: typeof widget.focusIndices === 'string' ? widget.focusIndices : '',
          pointIndices: typeof widget.pointIndices === 'string' ? widget.pointIndices : '',
          markIndices: typeof widget.markIndices === 'string' ? widget.markIndices : '',
          backgroundIndices: typeof widget.backgroundIndices === 'string' ? widget.backgroundIndices : ''
        });
        if (type === 'table') {
          normalized.tableData = normalizeTableData(widget.tableData, normalized.content);
          normalized.content = tableContentSummary(normalized.tableData);
          normalized.tableHeaderRow = widget.tableHeaderRow !== false;
          normalized.tableHeaderColumn = widget.tableHeaderColumn === true;
          normalized.tableHeaderFill = widget.tableHeaderFill || '#d9efeb';
          normalized.tableBodyFill = widget.tableBodyFill || '#ffffff';
          normalized.tableBorderColor = widget.tableBorderColor || '#344247';
          normalized.tableTextColor = widget.tableTextColor || '#1f282d';
          normalized.indexMode = 0;
          normalized.gap = 0;
          normalized.frameBackgroundEnabled = false;
          stripTableStructureStyles(normalized);
        }
        if (type === 'structure') {
          normalized.structureName = typeof widget.structureName === 'string'
            ? widget.structureName.slice(0, 80)
            : defaultStructureName(normalized.structureMode);
        }
        if (type === 'structure' && normalized.structureMode === 'binary_tree') {
          normalized.treeData = normalizeTreeData(widget.treeData, normalized.content);
        }
        if (type === 'structure' && normalized.structureMode === 'segment_tree') {
          const values = linearStructureValues(normalized.content);
          normalized.segmentDomainLength = segmentDomainLength(widget, values);
          normalized.content = normalizeSegmentValues(values, normalized.segmentDomainLength).join(', ');
        }
        if (normalized.structureFrameVersion < 4) {
          // Shared geometry understands legacy containers. Do not refit an
          // imported author's dimensions/position to repair editing controls.
          normalized.structureFrameVersion = 4;
        }
      }
      return normalized;
    }) : [];
  }

  // -----------------------------------------------------------------------------
  // Deck DOM 建立與局部更新
  // 依水平群組與垂直頁面重建 Reveal section，並在資料結構未變時選擇原地還原以保留編輯焦點。
  // -----------------------------------------------------------------------------
  function rebuildPositions() {
    slidePositions.clear();
    deck.groups.forEach((group, h) => {
      group.slides.forEach((slide, v) => {
        slidePositions.set(slide.id, { h, v });
      });
    });
  }

  function clampPosition() {
    currentH = Math.max(0, Math.min(currentH, deck.groups.length - 1));
    const group = getGroup(currentH);
    currentV = Math.max(0, Math.min(currentV, group ? group.slides.length - 1 : 0));
  }

  function renderDeck() {
    finishCodeAutoAnimation();
    finishFabricAutoAnimation();
    finishStructureAutoAnimation();
    disposeCanvases();
    rebuildPositions();
    slidesRoot.innerHTML = '';

    deck.groups.forEach((group, h) => {
      if (group.slides.length === 1) {
        slidesRoot.appendChild(createSlideSection(group.slides[0], h, 0));
        return;
      }

      const stack = document.createElement('section');
      stack.className = 'asm-stack';
      stack.dataset.groupId = group.id;
      group.slides.forEach((slide, v) => {
        stack.appendChild(createSlideSection(slide, h, v));
      });
      slidesRoot.appendChild(stack);
    });

    deck.groups.forEach(group => {
      group.slides.forEach(slide => {
        if (slide.kind !== 'algorithm-animation') syncUnifiedLayerStyles(slide, null);
      });
    });
    const buildGeneration = ++fabricBuildGeneration;
    fabricBuildPromise = buildFabricCanvases(buildGeneration);
    fabricBuildPromise.then(() => {
      if (buildGeneration !== fabricBuildGeneration || !customOverviewOpen) return;
      renderCustomOverview();
    });
    applyEditMode(document.body.classList.contains('asm-edit-mode'));
    syncTtsEditor();

    if (reveal) {
      reveal.sync();
      clampPosition();
      reveal.slide(currentH, currentV);
      setTimeout(() => {
        reveal.layout();
        refreshRevealWidgets();
        if (reveal.isOverview && reveal.isOverview()) {
          prepareOverview();
          refreshOverviewScrollbars();
        }
      }, 40);
    }
    updateAlgorithmEditButton();
  }

  function refreshCustomOverviewAfterFabricBuild({ scroll = false } = {}) {
    if (!customOverviewOpen) return;
    const buildGeneration = fabricBuildGeneration;
    fabricBuildPromise.then(() => {
      if (buildGeneration !== fabricBuildGeneration || !customOverviewOpen) return;
      renderCustomOverview();
      if (scroll) requestAnimationFrame(() => scrollCustomOverviewSelectionIntoView());
    });
  }

  async function restoreDeckInPlace(previousDeck) {
    finishCodeAutoAnimation();
    finishFabricAutoAnimation();
    finishStructureAutoAnimation();
    rebuildPositions();
    const previousSlides = new Map();
    previousDeck.groups.forEach(group => {
      group.slides.forEach(slide => previousSlides.set(slide.id, slide));
    });

    for (const group of deck.groups) {
      for (const slide of group.slides) {
        const section = document.querySelector(`section.asm-slide[data-slide-id="${slide.id}"]`);
        applySlideAutoAnimateAttributes(section, slide);
        if (slide.kind === 'algorithm-animation') {
          const before = previousSlides.get(slide.id);
          if (JSON.stringify(before?.animation) !== JSON.stringify(slide.animation)) refreshAlgorithmSlideInPlace(slide);
          continue;
        }
        reconcileSlideWidgets(section?.querySelector('.widget-layer'), slide, previousSlides.get(slide.id));
        const canvas = fabricCanvases.get(slide.id);
        if (!canvas) continue;
        await loadSlideCanvas(canvas, slide);
        syncFabricFragmentProxies(slide.id, canvas);
      }
    }

    if (selectedWidgetId && !getWidget(selectedWidgetId).widget) selectedWidgetId = null;
    applyEditMode(document.body.classList.contains('asm-edit-mode'));
    if (reveal) {
      syncRevealPreservingPosition();
      reveal.layout();
    }
    if (selectedWidgetId) showWidgetEditor(selectedWidgetId);
    else showDefaultPanel();
    updateAlgorithmEditButton();
    syncTtsEditor();
    updateDiagnostics();
  }

  function refreshRevealWidgets() {
    const highlightPlugin = reveal && reveal.getPlugin && reveal.getPlugin('highlight');
    document.body.dataset.highlightApi = highlightPlugin ? Object.keys(highlightPlugin).join(',') : 'missing';
    document.querySelectorAll('.code-widget').forEach(el => {
      const found = getWidget(el.dataset.widgetId);
      if (!found.widget) return;
      paintWidgetElement(el, found.widget);
      highlightCodeWidget(el);
    });
    document.querySelectorAll('.structure-widget').forEach(el => {
      const found = getWidget(el.dataset.widgetId);
      if (found.widget) paintStructureWidget(el, found.widget);
    });
    renderMathWidgets(slidesRoot);
    autoSizeLatexWidgets(slidesRoot);
    if (reveal) reveal.layout();
  }

  function refreshWidgetElement(el, widget) {
    if (!el || !widget) return;
    if (widget.type === 'code') {
      paintWidgetElement(el, widget);
      highlightCodeWidget(el);
    } else if (isCellGridWidget(widget)) {
      paintStructureWidget(el, widget);
    } else if (widget.type === 'video') {
      paintVideoWidgetIfChanged(el, widget);
    } else if (isUnsupportedWidget(widget)) {
      paintWidgetElement(el, widget);
    } else {
      // In-place import/history restore must refresh the source before rendering.
      paintWidgetElement(el, widget);
      renderMathWidgets(el);
      autoSizeLatexWidgets(el);
    }
    if (reveal) reveal.layout();
  }

  function highlightCodeWidget(el) {
    const code = el && el.querySelector('code');
    if (!code) return;
    code.removeAttribute('data-highlighted');
    const highlightPlugin = reveal && reveal.getPlugin && reveal.getPlugin('highlight');
    if (highlightPlugin && highlightPlugin.highlightBlock) {
      highlightPlugin.highlightBlock(code);
    } else if (window.hljs) {
      window.hljs.highlightElement(code);
    }
    if (!el.dataset.codeAutoAnimating) {
      const widget = getWidget(el.dataset.widgetId).widget;
      scrollCodeWidgetToFocus(el, widget);
      requestAnimationFrame(() => scrollCodeWidgetToFocus(el, widget));
    }
  }

  function focusedCodeLineNumbers(focusLines, totalLines) {
    const selected = new Set();
    String(focusLines || '').split(',').forEach(part => {
      const match = part.trim().match(/^(\d+)(?:-(\d+))?$/);
      if (!match) return;
      const start = Math.max(1, Math.min(totalLines, Number(match[1])));
      const end = Math.max(1, Math.min(totalLines, Number(match[2] || match[1])));
      for (let line = Math.min(start, end); line <= Math.max(start, end); line += 1) selected.add(line);
    });
    return Array.from(selected).sort((a, b) => a - b);
  }

  function codeFocusScrollTop(el, widget) {
    const pre = el?.querySelector('pre');
    const code = pre?.querySelector('code');
    if (!pre || !code || !widget) return 0;
    const lines = focusedCodeLineNumbers(widget.focusLines, String(widget.content || '').split('\n').length);
    if (!lines.length) return 0;
    const rows = Array.from(code.querySelectorAll('.hljs-ln tr'));
    const firstRow = rows[lines[0] - 1];
    const lastRow = rows[lines[lines.length - 1] - 1];
    const lineHeight = parseFloat(getComputedStyle(code).lineHeight) || (Number(widget.fontSize) || 21) * 1.2;
    const preRect = pre.getBoundingClientRect();
    const scaleY = pre.clientHeight ? preRect.height / pre.clientHeight : 1;
    const top = firstRow
      ? ((firstRow.getBoundingClientRect().top - preRect.top) / (scaleY || 1)) + pre.scrollTop
      : (lines[0] - 1) * lineHeight;
    const bottom = lastRow
      ? ((lastRow.getBoundingClientRect().bottom - preRect.top) / (scaleY || 1)) + pre.scrollTop
      : lines[lines.length - 1] * lineHeight;
    const viewportHeight = Math.max(1, pre.clientHeight);
    const focusCenter = (top + bottom - 1) / 2;
    const targetScrollTop = Math.max(0, Math.min(pre.scrollHeight - viewportHeight, focusCenter - (viewportHeight / 2)));
    return targetScrollTop;
  }

  function scrollCodeWidgetToFocus(el, widget, behavior = 'auto') {
    const pre = el?.querySelector('pre');
    if (!pre || !widget) return;
    pre.scrollTo({ top: codeFocusScrollTop(el, widget), behavior });
  }

  let codeFocusEntryFrame = 0;
  function scheduleCurrentSlideCodeFocus() {
    cancelAnimationFrame(codeFocusEntryFrame);
    // Wait for slide visibility/layout and autoanimate to claim its targets.
    codeFocusEntryFrame = requestAnimationFrame(() => {
      codeFocusEntryFrame = requestAnimationFrame(() => {
        codeFocusEntryFrame = 0;
        if (!revealReady || reveal.isOverview() || isOverviewEditing()) return;
        reveal.getCurrentSlide()?.querySelectorAll('.code-widget').forEach(el => {
          if (el.dataset.codeAutoAnimating) return;
          const widget = getWidget(el.dataset.widgetId).widget;
          if (!widget || !focusedCodeLineNumbers(widget.focusLines, String(widget.content || '').split('\n').length).length) return;
          if (!el.querySelector('pre')?.clientHeight) return;
          scrollCodeWidgetToFocus(el, widget);
        });
      });
    });
  }

  // -----------------------------------------------------------------------------
  // LaTeX、動畫屬性與投影片 section
  // widget 內容在進 DOM 前先正規化；Reveal 動畫屬性由 slide 設定單向投影，避免 DOM 成為第二份狀態。
  // -----------------------------------------------------------------------------
  function normalizeLatexSource(source = '') {
    return String(source || '')
      .replace(/(^|[^\\])\/([a-zA-Z]+)/g, '$1\\$2')
      .trim();
  }

  function stripLatexDelimiters(source = '') {
    const text = normalizeLatexSource(source);
    const displayMatch = text.match(/^\\\[([\s\S]*)\\\]$/) || text.match(/^\$\$([\s\S]*)\$\$$/);
    const inlineMatch = text.match(/^\\\(([\s\S]*)\\\)$/) || text.match(/^\$([\s\S]*)\$$/);
    return (displayMatch || inlineMatch)?.[1] || text;
  }

  function latexToPlainText(source = '') {
    return stripLatexDelimiters(source)
      .replace(/\\leq\b/g, '\u2264')
      .replace(/\\geq\b/g, '\u2265')
      .replace(/\\neq\b/g, '\u2260')
      .replace(/\\times\b/g, '\u00d7')
      .replace(/\\cdot\b/g, '\u00b7')
      .replace(/\\rightarrow\b/g, '\u2192')
      .replace(/\\leftarrow\b/g, '\u2190')
      .replace(/\\alpha\b/g, '\u03b1')
      .replace(/\\beta\b/g, '\u03b2')
      .replace(/\\gamma\b/g, '\u03b3')
      .replace(/\\theta\b/g, '\u03b8')
      .replace(/\\pi\b/g, '\u03c0')
      .replace(/\\sum\b/g, '\u03a3')
      .replace(/\\frac\s*\{([^{}]+)\}\s*\{([^{}]+)\}/g, '$1/$2')
      .replace(/[{}]/g, '')
      .replace(/\\/g, '');
  }

  function renderMathWidgets(root) {
    const elements = [
      ...(root?.matches?.('.latex-content') ? [root] : []),
      ...Array.from(root?.querySelectorAll?.('.latex-content') || [])
    ].filter(el => {
      const source = normalizeLatexSource(el.dataset.latexSource || el.textContent || '');
      el.dataset.latexSource = source;
      return el.dataset.latexRenderedSource !== source;
    });
    elements.forEach(el => {
      el.textContent = el.dataset.latexSource || '';
    });
    if (!elements.length) return;
    if (window.katex?.render) {
      elements.forEach(el => {
        try {
          window.katex.render(stripLatexDelimiters(el.dataset.latexSource), el, { throwOnError: false });
          el.dataset.latexRenderedSource = el.dataset.latexSource;
          el.dataset.latexRenderedEngine = 'katex';
        } catch (err) {
          console.warn('KaTeX render failed', err);
          el.textContent = latexToPlainText(el.dataset.latexSource);
          el.dataset.latexRenderedSource = el.dataset.latexSource;
          el.dataset.latexRenderedEngine = 'plain';
        }
      });
      return;
    }
    if (window.MathJax?.typesetPromise) {
      window.MathJax.typesetPromise(elements.length ? elements : [root]).then(() => {
        elements.forEach(el => {
          if ((el.textContent || '').trim() === (el.dataset.latexSource || '').trim()) {
            el.textContent = latexToPlainText(el.dataset.latexSource);
          }
          el.dataset.latexRenderedSource = el.dataset.latexSource;
          el.dataset.latexRenderedEngine = 'mathjax';
        });
      }).catch(err => {
        console.warn('MathJax render failed', err);
        elements.forEach(el => {
          el.textContent = latexToPlainText(el.dataset.latexSource);
          el.dataset.latexRenderedSource = el.dataset.latexSource;
          el.dataset.latexRenderedEngine = 'plain';
        });
      });
      return;
    }
    if (window.renderMathInElement) {
      window.renderMathInElement(root, {
        delimiters: [
          { left: '$$', right: '$$', display: true },
          { left: '$', right: '$', display: false },
          { left: '\\(', right: '\\)', display: false },
          { left: '\\[', right: '\\]', display: true }
        ]
      });
      elements.forEach(el => {
        if (!el.querySelector('.katex') && (el.textContent || '').trim() === (el.dataset.latexSource || '').trim()) {
          el.textContent = latexToPlainText(el.dataset.latexSource);
        }
        el.dataset.latexRenderedSource = el.dataset.latexSource;
        el.dataset.latexRenderedEngine = 'auto-render';
      });
      return;
    }
    elements.forEach(el => {
      el.textContent = latexToPlainText(el.dataset.latexSource);
      el.dataset.latexRenderedSource = el.dataset.latexSource;
      el.dataset.latexRenderedEngine = 'plain';
    });
  }

  function autoSizeLatexWidgets(root = document) {
    let changed = false;
    const widgets = [
      ...(root?.matches?.('.latex-widget') ? [root] : []),
      ...Array.from(root?.querySelectorAll?.('.latex-widget') || [])
    ];
    widgets.forEach(el => {
      if (!slidesRoot.contains(el)) return;
      const content = el.querySelector('.latex-content');
      const rendered = content && (content.querySelector('.katex') || content);
      if (!content || !rendered) return;
      const found = getWidget(el.dataset.widgetId);
      if (!found.widget || found.widget.manualSize) return;
      // CSS rotation changes the screen AABB, not the formula's intrinsic size.
      const savedTransform = el.style.transform;
      el.style.transform = '';
      let renderedRect, contentRect;
      try { renderedRect = rendered.getBoundingClientRect(); contentRect = content.getBoundingClientRect(); }
      finally { el.style.transform = savedTransform; }
      const layerRect = el.closest('.widget-layer').getBoundingClientRect();
      if (layerRect.width <= 1 || layerRect.height <= 1) return;
      const scaleX = layerRect.width / SLIDE_W;
      const scaleY = layerRect.height / SLIDE_H;
      const rawOffsetX = (renderedRect.left - contentRect.left) / scaleX;
      const rawOffsetY = (renderedRect.top - contentRect.top) / scaleY;
      const width = Math.max(20, renderedRect.width / scaleX);
      const height = Math.max(20, renderedRect.height / scaleY);

      const changedWidget = Math.abs((found.widget.w || 0) - width) > 0.5
        || Math.abs((found.widget.h || 0) - height) > 0.5
        || Math.abs((found.widget.cropX || 0) - rawOffsetX) > 0.5
        || Math.abs((found.widget.cropY || 0) - rawOffsetY) > 0.5;
      if (changedWidget) changed = true;
      found.widget.w = width;
      found.widget.h = height;
      found.widget.cropX = rawOffsetX;
      found.widget.cropY = rawOffsetY;
      found.widget.manualSize = false;
      el.dataset.manualSize = 'false';
      el.style.left = `${found.widget.x}px`;
      el.style.top = `${found.widget.y}px`;
      el.style.width = `${width}px`;
      el.style.height = `${height}px`;
      positionWidgetContent(el, found.widget);
    });
    if (changed) saveDeck({ history: false });
  }

  let latexAutoSizeFrame = 0;
  function scheduleVisibleLatexAutoSize(section = reveal?.getCurrentSlide?.()) {
    cancelAnimationFrame(latexAutoSizeFrame);
    latexAutoSizeFrame = requestAnimationFrame(() => {
      latexAutoSizeFrame = requestAnimationFrame(() => {
        const current = section?.classList?.contains('present')
          ? section
          : reveal?.getCurrentSlide?.();
        autoSizeLatexWidgets(current || slidesRoot);
        reveal?.layout?.();
      });
    });
  }

  function applyAnimationAttributes(el, source) {
    const animation = normalizeAnimationSettings(source);
    FRAGMENT_STYLE_CLASSES.forEach(className => el.classList.remove(className));
    el.classList.toggle('fragment', animation.fragmentEnabled);
    if (animation.fragmentEnabled && animation.fragmentStyle) el.classList.add(animation.fragmentStyle);
    if (source.type === 'code' && animation.transitionId) el.dataset.codeTransition = 'true';
    else delete el.dataset.codeTransition;
    if (isCellGridWidget(source) && animation.transitionId) el.dataset.structureTransition = 'true';
    else delete el.dataset.structureTransition;
    if (source.type !== 'code' && !isCellGridWidget(source) && animation.transitionId) el.dataset.id = animation.transitionId;
    else delete el.dataset.id;
    if (animation.fragmentEnabled && animation.fragmentIndex !== null) {
      el.dataset.fragmentIndex = String(animation.fragmentIndex);
    } else {
      delete el.dataset.fragmentIndex;
    }
  }

  function slideUsesAutoAnimate(slide) {
    const widgets = normalizeWidgets(slide.widgets);
    const objects = ((slide.canvas && slide.canvas.objects) || []);
    return [...widgets, ...objects].some(item => normalizeAnimationSettings(item).transitionId);
  }

  function applySlideAutoAnimateAttributes(section, slide) {
    if (!section) return;
    if (slideUsesAutoAnimate(slide)) {
      if (!section.hasAttribute('data-auto-animate')) section.setAttribute('data-auto-animate', '');
      section.setAttribute('data-auto-animate-unmatched', 'false');
    } else {
      section.removeAttribute('data-auto-animate');
      section.removeAttribute('data-auto-animate-unmatched');
    }
  }

  function syncSlideAutoAnimate(slide) {
    if (!slide) return;
    const section = document.querySelector(`section.asm-slide[data-slide-id="${slide.id}"]`);
    applySlideAutoAnimateAttributes(section, slide);
  }

  function createSlideSection(slide, h, v) {
    const section = document.createElement('section');
    section.className = 'asm-slide';
    section.dataset.slideId = slide.id;
    section.dataset.h = String(h);
    section.dataset.v = String(v);
    applySlidePageEnterState(section, slide.id);
    applySlideAutoAnimateAttributes(section, slide);
    if (slide.kind === 'algorithm-animation') {
      section.classList.add('algorithm-animation-slide');
      renderAlgorithmSlide(section, slide);
      appendSlideEdgeAddButtons(section, slide.id);
      return section;
    }
      section.innerHTML = `
        <div class="asm-slide-frame-content">
          <div class="fabric-host" data-slide-id="${slide.id}">
            <canvas id="fabric-${slide.id}" width="${SLIDE_W}" height="${SLIDE_H}"></canvas>
          </div>
          <div class="widget-layer" data-slide-id="${slide.id}"></div>
          <div class="asm-selection-overlay-layer" data-slide-id="${slide.id}" aria-hidden="true">
            <div class="asm-marquee-selection-box" hidden></div>

            <div class="asm-structure-cell-selection-box" hidden></div>
          </div>
        </div>
      `;
    renderSlideWidgets(section.querySelector('.widget-layer'), slide);
    syncUnifiedLayerStyles(slide, null);
    appendSlideEdgeAddButtons(section, slide.id);
    return section;
  }

  function renderAlgorithmSlide(section, slide) {
    const animation = normalizeAlgorithmAnimation(slide.animation);
    const hasScript = !!animation.scriptContent || !!animation.traceRef || !!animation.traceDocument?.frames?.length;
    const rebuildPending = !hasScript && animation.rebuild && !animation.rebuildError;
    section.innerHTML = `
      <div class="asm-slide-frame-content">
        <iframe
          class="algorithm-slide-frame${hasScript ? ' is-loading' : ''}"
          data-slide-id="${slide.id}"
          title="Algorithm animation"
          src="about:blank"
          ${hasScript ? '' : 'hidden'}
        ></iframe>
        <div class="algorithm-slide-placeholder" ${hasScript ? 'hidden' : ''}>
          <div>演算法動畫投影片<span>${rebuildPending ? '正在建立動畫，投影片其他內容可先瀏覽' : '點選左側橘色按鈕輸入程式碼並編譯'}</span></div>
        </div>
      </div>
    `;
    if (animation.rebuildError) {
      section.querySelector('.algorithm-slide-placeholder span').textContent = '原始資料已匯入，請編輯程式並 RUN';
    }
  }

  function appendSlideEdgeAddButtons(section, slideId) {
    section.insertAdjacentHTML('beforeend', `
      <button class="slide-edge-add slide-edge-add-right" type="button" data-add-slide-right="${slideId}" title="向右新增投影片" aria-label="向右新增投影片">+</button>
      <button class="slide-edge-add slide-edge-add-bottom" type="button" data-add-slide-bottom="${slideId}" title="向下新增投影片" aria-label="向下新增投影片">+</button>
    `);
  }

  function disposeCanvases() {
    fabricCanvases.forEach(canvas => canvas.dispose());
    fabricCanvases.clear();
  }

  function renderSlideWidgets(layer, slide) {
    if (!layer) return;
    layer.innerHTML = '';
    normalizeWidgets(slide.widgets).forEach(widget => {
      layer.appendChild(createWidgetElement(widget));
    });
  }

  function reconcileSlideWidgets(layer, slide, previousSlide) {
    if (!layer) return;
    const previousWidgets = new Map(normalizeWidgets(previousSlide?.widgets).map(widget => [widget.id, widget]));
    const widgets = normalizeWidgets(slide.widgets);
    const widgetIds = new Set(widgets.map(widget => widget.id));
    layer.querySelectorAll('.slide-widget').forEach(el => {
      if (!widgetIds.has(el.dataset.widgetId)) el.remove();
    });
    widgets.forEach(widget => {
      let el = layer.querySelector(`.slide-widget[data-widget-id="${widget.id}"]`);
      if (!el) {
        el = createWidgetElement(widget);
        layer.appendChild(el);
        refreshWidgetElement(el, widget);
        return;
      }
      syncWidgetElementInPlace(el, widget, previousWidgets.get(widget.id));
      layer.appendChild(el);
    });
  }

  function syncWidgetElementInPlace(el, widget, previousWidget) {
    el.dataset.widgetType = widget.type;
    el.classList.toggle('table-widget', widget.type === 'table');
    el.classList.toggle('structure-widget', isCellGridWidget(widget));
    el.classList.toggle('code-widget', widget.type === 'code');
    el.classList.toggle('latex-widget', widget.type === 'latex');
    el.classList.toggle('video-widget', widget.type === 'video');
    el.classList.toggle('unsupported-widget', isUnsupportedWidget(widget));
    el.dataset.manualSize = widget.manualSize ? 'true' : 'false';
    el.style.left = `${widget.x}px`;
    el.style.top = `${widget.y}px`;
    el.style.width = `${widget.w}px`;
    el.style.height = `${widget.h}px`;
    el.style.fontSize = `${widget.fontSize}px`;
    el.style.zIndex = String(Math.round(Number(widget.layerIndex) || WIDGET_LAYER_ABOVE_BASE));
    applyAnimationAttributes(el, widget);
    const contentChanged = !previousWidget || [
      'type', 'content', 'language', 'focusLines', 'showLineNumbers', 'fontSize', 'scale', 'cropX', 'cropY',
      'videoId', 'startSeconds', 'endSeconds', 'muted', 'title'
    ].some(key => previousWidget[key] !== widget[key]);
    const structureChanged = isCellGridWidget(widget) && (!previousWidget || [
      'structureMode', 'structureName', 'indexMode', 'indexBase', 'segmentDomainLength', 'itemsPerRow', 'gap', 'cellSize',
      'baseFill', 'borderColor', 'textColor', 'lineColor',
      'highlightColor', 'focusColor', 'pointColor', 'markColor', 'backgroundColor',
      'highlightIndices', 'focusIndices', 'pointIndices', 'markIndices', 'backgroundIndices',
      'annotationIndices', 'annotationColor',
      'annotationText', 'annotationLabels',
      'cellStyles',
      'tableData', 'tableHeaderRow', 'tableHeaderColumn',
      'tableHeaderFill', 'tableBodyFill', 'tableBorderColor', 'tableTextColor',
      'frameBackgroundEnabled', 'frameBackgroundColor', 'treeLayout', 'treeArrowColor',
      'treeData', 'structureFrameVersion',
      'w', 'h', 'structureScaleX', 'structureScaleY'
    ].some(key => previousWidget[key] !== widget[key]));
    if (contentChanged || structureChanged) refreshWidgetElement(el, widget);
    else positionWidgetContent(el, widget);
    el.classList.toggle('is-selected', selectedWidgetKeys.has(el.dataset.widgetId));
  }

  function createWidgetElement(widget) {
    const el = document.createElement('div');
    el.className = `slide-widget ${widget.type}-widget${widget.type === 'table' ? ' structure-widget' : ''}`;
    el.dataset.widgetId = widget.id;
    el.dataset.widgetType = widget.type;
    el.dataset.manualSize = widget.manualSize ? 'true' : 'false';
    el.draggable = false;
    el.style.left = `${widget.x}px`;
    el.style.top = `${widget.y}px`;
    el.style.width = `${widget.w}px`;
    el.style.height = `${widget.h}px`;
    el.style.fontSize = `${widget.fontSize}px`;
    el.style.zIndex = String(Math.round(Number(widget.layerIndex) || WIDGET_LAYER_ABOVE_BASE));
    applyAnimationAttributes(el, widget);
    paintWidgetElement(el, widget);
    return el;
  }

  function appendWidgetsToCurrentSlide(widgets) {
    const slide = getSlide();
    const layer = slide && document.querySelector(`.widget-layer[data-slide-id="${slide.id}"]`);
    if (!layer) return;
    selectedWidgetKeys.clear();
    document.querySelectorAll('.slide-widget.is-selected').forEach(el => el.classList.remove('is-selected'));
    widgets.forEach(widget => layer.appendChild(createWidgetElement(widget)));
  }

  function paintWidgetElement(el, widget) {
    el.innerHTML = '';
    if (widget.type === 'code') {
      el.innerHTML = `<div class="code-frame"><pre class="widget-content"><code class="language-${widget.language || 'cpp'}"></code></pre></div>`;
      const code = el.querySelector('code');
      code.textContent = widget.content || defaultCode();
      applyCodeFocusLines(code, widget.focusLines, widget.showLineNumbers);
    } else if (isCellGridWidget(widget)) {
      const content = document.createElement('div');
      content.className = 'widget-content structure-content';
      el.appendChild(content);
      window.AlgoStructureRenderer?.render(content, widget);
    } else if (widget.type === 'video') {
      paintVideoFacade(el, widget);
    } else if (isUnsupportedWidget(widget)) {
      const content = document.createElement('div');
      content.className = 'widget-content unsupported-content';
      content.textContent = `此版本不支援的元件（${String(widget.type).slice(0, 40)}），內容會原樣保留`;
      el.appendChild(content);
    } else {
      const content = document.createElement('div');
      content.className = 'widget-content latex-content';
      const latexSource = normalizeLatexSource(widget.content || String.raw`\(\sum_{i=1}^{n} i = \frac{n(n+1)}{2}\)`);
      content.dataset.latexSource = latexSource;
      content.textContent = latexSource;
      el.appendChild(content);
      renderMathWidgets(content);
    }
    positionWidgetContent(el, widget);

  }

  function paintStructureWidget(el, widget) {
    if (!el || !widget || !isCellGridWidget(widget)) return;
    let content = el.querySelector('.structure-content');
    if (!content) {
      paintWidgetElement(el, widget);
      return;
    }
    content.style.width = `${widget.w}px`;
    content.style.height = `${widget.h}px`;
    window.AlgoStructureRenderer?.render(content, widget);
    restoreStructureCellSelection(el);
  }

  function positionWidgetContent(el, widget) {
    el.style.transformOrigin = 'center center';
    el.style.transform = (widget.angle || widget.skewX) ? `rotate(${widget.angle || 0}deg) skewX(${widget.skewX || 0}deg)` : '';
    const content = el.querySelector('.widget-content');
    if (!content) return;
    if (widget.type === 'code' || isCellGridWidget(widget)) {
      const code = content.querySelector('code');
      const frame = el.querySelector('.code-frame');
      if (frame) {
        frame.style.width = `${widget.w}px`;
        frame.style.height = `${widget.h}px`;
      }
      content.style.left = '0px';
      content.style.top = '0px';
      content.style.width = `${widget.w}px`;
      content.style.height = `${widget.h}px`;
      content.style.transform = '';
      if (isCellGridWidget(widget)) {
        window.AlgoStructureRenderer?.render(content, widget);
        restoreStructureCellSelection(el);
        return;
      }
      if (code) {
        code.style.left = '0px';
        code.style.width = '100%';
        code.style.transform = '';
      }
      return;
    }
    content.style.left = `${-(widget.cropX || 0)}px`;
    content.style.top = `${-(widget.cropY || 0)}px`;
    content.style.transformOrigin = '0 0';
    content.style.transform = widget.type === 'latex' ? `scale(${widget.scale || 1})` : '';
  }

  let fabricResolutionFrame = 0;
  let fabricResolutionTimer = null;

  function configureFabricResolution(canvas) {
    // Per-canvas backing density: keep Fabric logical coordinates and global DPR intact.
    canvas.__asmRasterScale = Math.max(1, window.devicePixelRatio || 1);
    canvas.getRetinaScaling = function () { return this.enableRetinaScaling ? this.__asmRasterScale : 1; };
    // 遠的頁會降到 1 以下（見 refreshFabricResolution），所以只要不是 1 就要套用縮放。
    canvas._isRetinaScaling = function () { return this.enableRetinaScaling && Math.abs(this.__asmRasterScale - 1) > 0.001; };
    canvas._initRetinaScaling = function () {
      const scale = this.getRetinaScaling();
      this.__initRetinaScaling(scale, this.lowerCanvasEl, this.contextContainer);
      if (this.upperCanvasEl) this.__initRetinaScaling(scale, this.upperCanvasEl, this.contextTop);
    };
  }

  // 每頁都有自己的 Fabric 畫布（含上層、編輯層、繪製層），27 頁就有 60 多個 1640×1080
  // 的畫布、約 500MB，切頁時瀏覽器合成會頓。只有目前這頁和相鄰頁保留原解析度，
  // 其他頁降到 1/4（邊長），切過去時 slidechanged 會重算成原解析度。
  // 總覽縮圖用 toDataURL 另外重畫，不受影響。
  const FAR_SLIDE_RASTER_SCALE = 0.25;
  function nearbySlideIds() {
    const ids = new Set();
    const add = (h, v) => { const id = deck.groups[h]?.slides?.[v]?.id; if (id) ids.add(id); };
    const ordered = orderedDeckSlides();
    const index = ordered.findIndex(item => item.h === currentH && item.v === currentV);
    for (const offset of [-1, 0, 1]) if (ordered[index + offset]) ids.add(ordered[index + offset].slide.id);
    for (const [dh, dv] of [[0, -1], [0, 1], [-1, 0], [1, 0]]) add(currentH + dh, currentV + dv);
    add(currentH - 1, 0); add(currentH + 1, 0);
    return ids;
  }

  function refreshFabricResolution() {
    if (!revealReady) return;
    const active = currentFabricCanvas();
    const nearby = nearbySlideIds();
    let viewportChanged = false;
    let controlsChanged = false;
    for (const [slideId, canvas] of fabricCanvases) {
      const host = canvas.lowerCanvasEl.closest('.fabric-host');
      const frame = host?.parentElement;
      const rect = frame?.getBoundingClientRect();
      const workspace = document.querySelector('body > .reveal')?.getBoundingClientRect();
      const displayScale = rect?.width / SLIDE_W || 1;
      let bleed = FABRIC_BLEED;
      // 換頁動畫中投影片還在畫面外，照當下位置算會把留白算成上千 px（畫布數千像素見方，
      // 換頁卡到幾乎不動）；動畫中先不放大，slidetransitionend 再重算。
      const section = host?.closest('section.asm-slide');
      const sliding = [section, section?.parentElement].some(element =>
        element?.getAnimations?.().some(animation => animation.playState === 'running'));
      if (canvas === active && document.body.classList.contains('asm-edit-mode')
        && !isOverviewEditing() && rect?.width && workspace && !sliding) {
        const scaleY = rect.height / SLIDE_H;
        const outside = Math.max(FABRIC_BLEED,
          (rect.left - workspace.left) / displayScale, (workspace.right - rect.right) / displayScale,
          (rect.top - workspace.top) / scaleY, (workspace.bottom - rect.bottom) / scaleY);
        bleed = Math.ceil((outside + 32) / 64) * 64;
      }
      // Avoid changing Fabric's pointer coordinate system in mid-object-drag.
      if (canvas._currentTransform) bleed = canvas.__asmBleed ?? FABRIC_BLEED;
      const previousBleed = canvas.__asmBleed ?? FABRIC_BLEED;
      const width = SLIDE_W + bleed * 2, height = SLIDE_H + bleed * 2;
      const required = canvas === active ? Math.max(1, displayScale * (window.devicePixelRatio || 1)) : 1;
      // At most 32 million pixels per backing canvas; only the visible slide is dense.
      const limit = Math.min(8192 / width, 8192 / height, Math.sqrt(32000000 / (width * height)));
      const scale = canvas !== active && !nearby.has(slideId) && !canvas._currentTransform
        ? FAR_SLIDE_RASTER_SCALE
        : Math.min(limit, Math.ceil(required * 4) / 4);
      const changed = syncSelectionControlMetrics(canvas.getActiveObject(), canvas);
      controlsChanged ||= changed;
      if (previousBleed === bleed && Math.abs(canvas.getRetinaScaling() - scale) < 0.01) {
        if (changed) canvas.renderAll();
        continue;
      }
      const viewport = canvas.viewportTransform.slice();
      viewport[4] += bleed - previousBleed; viewport[5] += bleed - previousBleed;
      canvas.__asmBleed = bleed;
      frame?.style.setProperty('--fabric-bleed', `${bleed}px`);
      canvas.__asmRasterScale = scale;
      canvas.setDimensions({ width, height });
      canvas.setViewportTransform(viewport);
      canvas.calcOffset();
      viewportChanged ||= previousBleed !== bleed;
      canvas.lowerCanvasEl.dataset.rasterScale = String(scale);
      // Resizing clears the bitmap. Paint in this same task so the compositor
      // never presents an empty canvas between resizing and the next RAF.
      canvas.renderAll();
    }
    if (viewportChanged || controlsChanged) updateAlignmentToolbar();
  }

  function scheduleFabricResolution(settleZoom = false) {
    cancelAnimationFrame(fabricResolutionFrame);
    if (settleZoom !== true) fabricResolutionFrame = requestAnimationFrame(refreshFabricResolution);
    clearTimeout(fabricResolutionTimer);
    // Mode and zoom transforms animate for 320ms; redraw again at their final size.
    fabricResolutionTimer = setTimeout(refreshFabricResolution, settleZoom === true ? 180 : 400);
  }
  // -----------------------------------------------------------------------------
  // Fabric 畫布建立與事件接線
  // 每次 render 都以 generation 取消過期的非同步載入；事件完成後才把畫布內容同步回目前 slide。
  // -----------------------------------------------------------------------------
  async function buildFabricCanvases(buildGeneration = fabricBuildGeneration) {
    if (buildGeneration !== fabricBuildGeneration) return;
    document.body.dataset.fabricBuild = 'starting';
    patchFabricUnicodeGraphemes();
    patchFabricTextCompositionUnderline();
    patchFabricTextCursorBlink();
    for (const group of deck.groups) {
      for (const slide of group.slides) {
        if (buildGeneration !== fabricBuildGeneration) return;
        const el = document.getElementById(`fabric-${slide.id}`);
        if (!el) continue;
        try {
          const Fabric = f();
          const canvas = new Fabric.Canvas(el, {
            width: SLIDE_W + FABRIC_BLEED * 2,
            height: SLIDE_H + FABRIC_BLEED * 2,
            backgroundColor: 'rgba(0,0,0,0)',
            preserveObjectStacking: true,
            selection: true,
            selectionKey: ['shiftKey', 'ctrlKey', 'metaKey'],
            selectionColor: 'rgba(0, 0, 0, 0)',
            selectionBorderColor: 'rgba(0, 0, 0, 0)',
            targetFindTolerance: 8,
            stopContextMenu: true,
            uniformScaling: false,
            uniScaleKey: 'shiftKey'
          });

          configureFabricResolution(canvas);
          window.ASMFabricSelection.installDragThreshold(canvas, (object, event) => {
            if (!selectObjectInsideGroup(event)) placeTextCaret(object, event);
          });
          window.ASMSlideFabricLayers.install(canvas, () => getSlideById(slide.id)?.widgets || [], FABRIC_BLEED);
          fabricCanvases.set(slide.id, canvas);
          blockRevealNavigationWhileEditing(canvas);
          wireCanvas(canvas, slide);
          await loadSlideCanvas(canvas, slide);
          if (buildGeneration !== fabricBuildGeneration) {
            if (fabricCanvases.get(slide.id) === canvas) fabricCanvases.delete(slide.id);
            canvas.dispose();
            return;
          }
          syncFabricFragmentProxies(slide.id, canvas);
          syncUnifiedLayerStyles(slide, canvas);
        } catch (err) {
          if (buildGeneration !== fabricBuildGeneration) return;
          document.body.dataset.fabricBuild = `failed: ${err.message}`;
          console.error('Fabric canvas initialization failed', err);
          return;
        }
      }
    }
    if (buildGeneration !== fabricBuildGeneration) return;
    scheduleFabricResolution();
    document.body.dataset.fabricBuild = `ready:${fabricCanvases.size}`;
    updateDiagnostics();
  }

  function patchFabricTextCursorBlink() {
    const proto = f()?.IText?.prototype;
    if (!proto || proto.__asmCursorBlinkPatched) return;
    proto._animateCursor = function (obj, targetOpacity, duration, completeMethod) {
      let timer;
      const state = { isAborted: false, abort() { this.isAborted = true; clearTimeout(timer); } };
      obj._currentCursorOpacity = targetOpacity ? 1 : 0;
      if (obj.canvas && obj.selectionStart === obj.selectionEnd) obj.renderCursorOrSelection();
      timer = setTimeout(() => { if (!state.isAborted && obj.isEditing) obj[completeMethod](); }, 500);
      return state;
    };
    proto._onTickComplete = function () {
      this._currentTickCompleteState = this._animateCursor(this, 0, 500, '_tick');
    };
    proto.initDelayedCursor = function () {
      this.abortCursorAnimation();
      this._tick();
    };
    proto.__asmCursorBlinkPatched = true;
  }

  function patchFabricUnicodeGraphemes() {
    const Fabric = f();
    if (!Fabric?.util?.string || Fabric.util.string.__asmUnicodeGraphemesPatched) return;
    Fabric.util.string.graphemeSplit = unicodeGraphemes;
    Object.defineProperty(Fabric.util.string, '__asmUnicodeGraphemesPatched', { value: true });
  }

  function patchFabricTextCompositionUnderline() {
    const Fabric = f();
    const proto = Fabric?.IText?.prototype;
    if (!proto || proto.__asmCompositionUnderlinePatched || typeof proto.renderSelection !== 'function') return;
    const original = proto.renderSelection;
    const originalCompositionEnd = proto.onCompositionEnd;
    proto.onCompositionEnd = function (...args) {
      const result = originalCompositionEnd.apply(this, args);
      const textarea = this.hiddenTextarea;
      // Fabric 5 only flips inCompositionMode. A confirming Enter may have no
      // subsequent input event, so clear the transient overlay here, including
      // dashed strokes outside Fabric's usual text-area clearing rectangle.
      // Keep native selection (UTF-16) separate from Fabric's grapheme offsets.
      if (textarea && textarea.value === this.text) {
        const selection = this.fromStringToGraphemeSelection(
          textarea.selectionStart, textarea.selectionEnd, this.text
        );
        this.selectionStart = selection.selectionStart;
        this.selectionEnd = selection.selectionEnd;
      }
      this.compositionStart = this.compositionEnd = textarea?.selectionStart ?? 0;
      if (this.isEditing) {
        this.initDelayedCursor();
        refreshEditingTextCursor(this);
        this.canvas?.requestRenderAll();
      }
      return result;
    };
    proto.renderSelection = function (boundaries, ctx) {
      if (!this.inCompositionMode) return original.call(this, boundaries, ctx);
      try {
        const textareaStart = this.hiddenTextarea?.selectionStart ?? this.selectionStart ?? 0;
        const textareaEnd = this.hiddenTextarea?.selectionEnd ?? this.selectionEnd ?? textareaStart;
        const compositionStart = Number.isFinite(Number(this.compositionStart)) ? Number(this.compositionStart) : textareaStart;
        const compositionEnd = Number.isFinite(Number(this.compositionEnd)) ? Number(this.compositionEnd) : textareaEnd;
        const stringSelectionStart = Math.min(compositionStart, compositionEnd, textareaStart, textareaEnd);
        let stringSelectionEnd = Math.max(compositionStart, compositionEnd, textareaStart, textareaEnd);
        if (stringSelectionEnd <= stringSelectionStart) {
          stringSelectionEnd = Math.min((this.text || '').length, stringSelectionStart + 1);
        }
        const graphemeSelection = this.fromStringToGraphemeSelection(
          stringSelectionStart, stringSelectionEnd, this.text || ''
        );
        const selectionStart = graphemeSelection.selectionStart;
        const selectionEnd = graphemeSelection.selectionEnd;
        const start = this.get2DCursorLocation(selectionStart);
        const end = this.get2DCursorLocation(selectionEnd);
        const startLine = start.lineIndex;
        const endLine = end.lineIndex;
        // Cursor offsets can refer to the end of a multi-line composition.
        // Derive each line's own baseline, not the cursor's line-box bottom.
        let topOffset = 0;
        for (let i = 0; i < startLine; i++) topOffset += this.getHeightOfLine(i);
        ctx.save();
        ctx.strokeStyle = this.compositionColor || '#1d8f83';
        ctx.lineWidth = Math.max(1, 1 / ((this.scaleX || 1) * (this.canvas?.getZoom?.() || 1)));
        ctx.setLineDash([1, 2]);
        ctx.textBaseline = 'alphabetic';
        ctx.textAlign = this.direction === 'rtl' ? 'right' : 'left';
        ctx.direction = this.direction;
        for (let i = startLine; i <= endLine; i++) {
          const lineOffset = this._getLineLeftOffset(i) || 0;
          const lineHeight = this.getHeightOfLine(i);
          const startChar = i === startLine ? Math.max(0, start.charIndex) : 0;
          const endChar = i === endLine ? Math.max(0, end.charIndex) : (this._textLines[i]?.length || 0);
          const lineBounds = this.__charBounds[i] || [];
          const first = lineBounds[startChar] || lineBounds[0];
          const last = endChar > 0 ? lineBounds[endChar - 1] : first;
          if (first && last && endChar > startChar) {
            const sign = this.direction === 'rtl' ? -1 : 1;
            const left = boundaries.left + lineOffset;
            const baseline = boundaries.top + topOffset
              + lineHeight / this.lineHeight * (1 - this._fontSizeFraction);
            let x1 = Infinity, x2 = -Infinity, bottom = -Infinity;
            for (let j = startChar; j < endChar; j++) {
              const box = lineBounds[j], character = this._textLines[i]?.[j];
              if (!box || !character) continue;
              const style = this.getCompleteStyleDeclaration(i, j);
              ctx.font = this._getFontDeclaration(style);
              const metrics = ctx.measureText(character);
              if (!(metrics.actualBoundingBoxLeft + metrics.actualBoundingBoxRight > 0)) continue;
              const origin = left + sign * box.left;
              x1 = Math.min(x1, origin - metrics.actualBoundingBoxLeft);
              x2 = Math.max(x2, origin + metrics.actualBoundingBoxRight);
              bottom = Math.max(bottom, baseline + (Number(style.deltaY) || 0) + metrics.actualBoundingBoxDescent);
            }
            // Whitespace has an advance but no painted glyph. Keep its range
            // visible without including the final character-spacing allowance.
            if (!Number.isFinite(bottom)) {
              const start = left + sign * first.left;
              const finish = left + sign * (last.left + last.width - this._getWidthOfCharSpacing());
              x1 = Math.min(start, finish); x2 = Math.max(start, finish);
              bottom = baseline;
            }
            const y = bottom + ctx.lineWidth / 2;
            ctx.beginPath();
            ctx.moveTo(x1, y);
            ctx.lineTo(x2, y);
            ctx.stroke();
          }
          topOffset += lineHeight;
        }
        ctx.restore();
      } catch (err) {
        ctx.restore?.();
        return original.call(this, boundaries, ctx);
      }
    };
    Object.defineProperty(proto, '__asmCompositionUnderlinePatched', { value: true });
  }

  async function loadSlideCanvas(canvas, slide) {
    const json = normalizeCanvasJson(slide.canvas);
    suppressCanvasSave = true;
    try {
      await new Promise(resolve => {
        canvas.loadFromJSON(json, () => {
          // Undo/reload restores objects into an existing canvas. Its workspace
          // bleed may already have changed while images were being enlivened;
          // use the current value rather than the initial construction padding.
          const bleed = canvas.__asmBleed ?? FABRIC_BLEED;
          canvas.setViewportTransform([1, 0, 0, 1, bleed, bleed]);
          canvas.getObjects().forEach(configureObject);
          canvas.renderAll();
          resolve();
        });
      });
    } finally {
      suppressCanvasSave = false;
    }
  }

  function wireCanvas(canvas, slide) {
    const sync = (event, { syncFragments = false, textEdit = false, deferSave = false } = {}) => {
      if (suppressCanvasSave) return;
      const currentSlide = deck.groups.flatMap(group => group.slides).find(item => item.id === slide.id);
      if (!currentSlide) return;
      normalizeShapeGeometry(event && event.target, canvas);
      currentSlide.canvas = serializeFabricCanvas(canvas);
      if (textEdit) {
        recordTextEditChange(event?.target, { schedule: !event?.target?.inCompositionMode });
      } else if (!deferSave) {
        saveDeck({ history: !event?.target?.inCompositionMode });
      }
      syncSlideAutoAnimate(currentSlide);
      if (syncFragments) syncFabricFragmentProxies(currentSlide.id, canvas);
      updateObjectToolbar(canvas.getActiveObject(), canvas);
    };
    canvas.on('object:added', event => sync(event, { syncFragments: true }));
    canvas.on('object:modified', sync);
    canvas.on('object:removed', event => sync(event, { syncFragments: true }));
    canvas.on('text:changed', event => {
      if (event.target?.asmInlineScripts && event.target.isEditing) {
        event.target.asmInlineScriptBaseStyles = window.ASMInlineScripts.copyStyles(event.target.styles);
        if (!event.target.inCompositionMode) {
          applyInlineScripts(event.target, { allowEditing: true });
          event.target.__asmInlineScriptEditingFormatted = true;
        }
      }
      fitAutoTextWidth(event.target, canvas);
      refreshEditingTextCursor(event.target);
      sync(event, { textEdit: true });
    });
    canvas.on('text:editing:entered', event => {
      const obj = event.target;
      if (!obj) return;
      beginTextEditSession(canvas, slide, obj);
      if (!obj.asmInlineScripts) return;
      obj.styles = window.ASMInlineScripts.copyStyles(obj.asmInlineScriptBaseStyles || {});
      bindInlineScriptEditingInput(obj);
      applyInlineScripts(obj, { allowEditing: true });
      obj.__asmInlineScriptEditingFormatted = true;
    });
    canvas.on('text:editing:exited', event => {
      const obj = event.target;
      if (!obj) return;
      if (obj.asmInlineScripts) {
        unbindInlineScriptEditingInput(obj);
        if (!obj.__asmInlineScriptEditingFormatted) {
          obj.asmInlineScriptBaseStyles = window.ASMInlineScripts.copyStyles(obj.styles);
        }
        applyInlineScripts(obj, { allowEditing: true });
        delete obj.__asmInlineScriptEditingFormatted;
      }
      sync(event, { deferSave: true });
      finishTextEditSession();
    });
    // Fabric clears/replaces its active selection after exiting text editing.
    // Wait until that transition finishes so an empty text still being edited,
    // or retained in a multi-selection, is never removed prematurely.
    const removeDeselectedEmptyText = event => {
      if (suppressCanvasSave || canvas.__asmSerializingSelection) return;
      const candidates = event?.deselected || (event?.target ? [event.target] : []);
      queueMicrotask(() => {
        if (suppressCanvasSave || canvas.__asmSerializingSelection) return;
        const selected = canvas.getActiveObjects();
        candidates.forEach(object => {
          if (isTextObject(object) && !String(object.text || '').trim()
            && !object.isEditing && !selected.includes(object)
            && canvas.getObjects().includes(object)) {
            // Use the normal removal path to persist the deletion and support undo.
            canvas.remove(object);
            canvas.requestRenderAll();
          }
        });
      });
    };
    canvas.on('text:editing:exited', removeDeselectedEmptyText);
    canvas.on('selection:updated', removeDeselectedEmptyText);
    canvas.on('selection:cleared', removeDeselectedEmptyText);
    canvas.on('selection:created', e => {
      if (canvas.__asmSerializingSelection) return;
      const additive = additiveCanvasSelectionGesture
        || !!(e.e?.shiftKey || e.e?.ctrlKey || e.e?.metaKey);
      if (!canvas.__asmWidgetMarquee && !additive) exitWidgetEditorIfNeeded();
      configureSelectionControls(canvas.getActiveObject());
      updateObjectToolbar(e.selected && e.selected[0], canvas);
      updateAlignmentToolbar();
      canvas.requestRenderAll();
    });
    canvas.on('selection:updated', e => {
      if (canvas.__asmSerializingSelection) return;
      const additive = additiveCanvasSelectionGesture
        || !!(e.e?.shiftKey || e.e?.ctrlKey || e.e?.metaKey);
      if (!canvas.__asmWidgetMarquee && !additive) exitWidgetEditorIfNeeded();
      configureSelectionControls(canvas.getActiveObject());
      updateObjectToolbar(e.selected && e.selected[0], canvas);
      updateAlignmentToolbar();
      canvas.requestRenderAll();
    });
    canvas.on('selection:cleared', () => {
      if (canvas.__asmSerializingSelection) return;
      hideObjectToolbar();
      if (!selectedWidgetId) showDefaultPanel();
      updateAlignmentToolbar();
      clearSnapGuides();
    });
    canvas.on('mouse:down', e => {
      if (!e.target && document.body.classList.contains('asm-edit-mode')) {
        const start = marqueePointForCanvas(canvas, e.e);
        if (start) canvas.__asmWidgetMarquee = {
          start,
          end: start,
          additive: !!(e.e?.shiftKey || e.e?.ctrlKey || e.e?.metaKey)
        };
        updateMarqueeSelectionOverlay(slide.id, start, start);
      } else {
        canvas.__asmWidgetMarquee = null;
        hideMarqueeSelectionOverlay(slide.id);
      }
      if (e.target) {
        enableTextInteractionCache(e.target);
        e.target.__asmMoveOrigin = {
          left: e.target.left || 0,
          top: e.target.top || 0
        };
        e.target.__asmShiftLockAxis = null;
      }
    });
    canvas.on('object:moving', e => {
      finishFabricAutoAnimation();
      enableTextInteractionCache(e.target);
      canvas.__asmInteractionDirty = true;
      constrainFabricMoveWithShift(e);
      applyFabricObjectSnap(e, canvas);
      updateObjectToolbar(e.target, canvas);
    });
    canvas.on('mouse:move', e => {
      if (!canvas.__asmWidgetMarquee) return;
      const end = marqueePointForCanvas(canvas, e.e);
      if (!end) return;
      canvas.__asmWidgetMarquee.end = end;
      updateMarqueeSelectionOverlay(slide.id, canvas.__asmWidgetMarquee.start, end);
    });
    canvas.on('before:transform', ({ transform }) => {
      const obj = transform?.target;
      if (!isTextObject(obj) || transform.action !== 'resizing') return;
      // A width change can add/remove wrapped lines. Pin the visible top edge,
      // even for saved textboxes whose stored vertical origin is center/bottom.
      transform.__asmTextWidthAnchor = obj.getPointByOrigin(transform.originX, 'top');
    });
    const onTextOrObjectResize = e => {
      enableTextInteractionCache(e.target);
      canvas.__asmInteractionDirty = true;
      keepShapeStrokeUniform(e.target, canvas);
      const widthOnly = e.transform?.action === 'resizing';
      normalizeTextBoxResize(e.target, canvas, widthOnly);
      applyFabricResizeSnap(e, canvas);
      normalizeTextBoxResize(e.target, canvas, widthOnly);
      if (e.transform?.__asmTextWidthAnchor) {
        e.target.setPositionByOrigin(e.transform.__asmTextWidthAnchor, e.transform.originX, 'top');
        e.target.setCoords();
      }
      updateObjectToolbar(e.target, canvas);
    };
    canvas.on('object:scaling', onTextOrObjectResize);
    canvas.on('object:resizing', onTextOrObjectResize);
    canvas.on('object:rotating', e => {
      enableTextInteractionCache(e.target);
      canvas.__asmInteractionDirty = true;
      clearSnapGuides();
      updateObjectToolbar(e.target, canvas);
    });
    canvas.on('mouse:up', e => {
      const widgetMarquee = canvas.__asmWidgetMarquee;
      canvas.__asmWidgetMarquee = null;
      if (widgetMarquee) {
        widgetMarquee.end = marqueePointForCanvas(canvas, e.e) || widgetMarquee.start;
        applyWidgetMarqueeSelection(canvas, slide, widgetMarquee);
      }
      hideMarqueeSelectionOverlay(slide.id);
      restoreTextInteractionCache(canvas);
      if (canvas.__asmInteractionDirty) {
        canvas.__asmInteractionDirty = false;
        sync({ target: canvas.getActiveObject() });
      }
      clearSnapGuides();
      canvas.getObjects().forEach(obj => {
        obj.__asmMoveOrigin = null;
        obj.__asmShiftLockAxis = null;
      });
      updateObjectToolbar(canvas.getActiveObject(), canvas);
      scheduleFabricResolution();
    });
    canvas.on('text:selection:changed', e => updateObjectToolbar(e.target, canvas));
    canvas.on('text:editing:entered', e => {
      if (e.target) {
        e.target.set?.({
          hasBorders: true,
          hasControls: true,
          cornerSize: 8,
          touchCornerSize: 14,
          padding: 0,
          cursorDelay: 500,
          cursorDuration: 500,
          compositionColor: '#1d8f83'
        });
        syncSelectionControlMetrics(e.target, canvas);
        e.target.setCoords?.();
        const textarea = e.target.hiddenTextarea;
        // Composition updates stay in the lightweight text session and commit
        // once the browser reports the final composed value.
        if (textEditSession?.object === e.target) {
          textEditSession.compositionEndHandler = () => sync({ target: e.target }, { textEdit: true });
          textarea?.addEventListener('compositionend', textEditSession.compositionEndHandler);
        }
        commitPendingColorHistory();
        // Import JSON can omit Fabric defaults and generated object IDs. The
        // first text edit serializes every sibling too. Canonicalize the current
        // baseline before typing so those initialization changes are not mistaken
        // for another user's operation when comparing text history snapshots.
        const currentSlide = deck.groups.flatMap(group => group.slides).find(item => item.id === slide.id);
        if (currentSlide && historyIndex >= 0) {
          const baseline = JSON.parse(history[historyIndex]);
          const baselineSlide = baseline.groups.flatMap(group => group.slides).find(item => item.id === slide.id);
          if (baselineSlide) {
            currentSlide.canvas = serializeFabricCanvas(canvas);
            baselineSlide.canvas = clone(currentSlide.canvas);
            history[historyIndex] = JSON.stringify(baseline);
          }
        }
        rememberEditingTextSelection();
      }
      updateObjectToolbar(e.target, canvas);
      canvas.requestRenderAll();
    });
    canvas.on('text:editing:exited', () => {
      textSelection = null;
      hideObjectToolbar({ keepAnimation: true });
      showFabricObjectEditor(canvas.getActiveObject());
    });
    canvas.on('after:render', () => {
      syncPresentationTextLayer(canvas);
      drawEditingTextControls(canvas);
      if (canvas === currentFabricCanvas()) updateGroupSelectionOverlay();
    });
  }

  function drawEditingTextControls(canvas) {
    const obj = canvas?.getActiveObject?.();
    if (!obj || !isTextObject(obj) || !obj.isEditing || typeof obj._renderControls !== 'function') return;
    const ctx = canvas.contextTop;
    if (!ctx) return;
    obj._renderControls(ctx, {
      hasBorders: true,
      hasControls: true,
      cornerColor: obj.cornerColor,
      cornerStrokeColor: obj.cornerStrokeColor,
      borderColor: obj.borderColor
    });
  }

  function syncSelectionControlMetrics(obj, canvas = obj?.canvas) {
    if (!obj?.set) return false;
    const frame = canvas?.upperCanvasEl?.closest('.asm-slide-frame-content') || currentSlideViewportFrame();
    const displayScale = (frame?.getBoundingClientRect().width || SLIDE_W) / SLIDE_W;
    // Specify sizes at the UI's 100% view, then convert back to canvas units.
    // The canvas backing density is unrelated to the displayed handle size.
    const factor = slideViewportZoom / displayScale;
    const values = { cornerSize: 8 * factor, touchCornerSize: 14 * factor, borderScaleFactor: factor };
    if (Object.entries(values).every(([key, value]) => Math.abs(obj[key] - value) < .001)) return false;
    obj.set(values);
    if (isSegmentObject(obj)) Object.values(obj.controls || {}).forEach(control => {
      control.touchSizeX = control.touchSizeY = 18 * factor;
    });
    obj.setCoords?.();
    return true;
  }

  function configureSelectionControls(obj) {
    if (!obj?.set) return;
    obj.set({
      cornerColor: '#1d8f83',
      cornerStrokeColor: '#1d8f83',
      borderColor: '#1d8f83',
      cornerStyle: 'circle',
      transparentCorners: false,
      cornerSize: 8,
      touchCornerSize: 14,
      padding: 0,
      borderDashArray: null,
      cornerDashArray: null,
      borderScaleFactor: 1
    });
    syncSelectionControlMetrics(obj);
    if (isSegmentObject(obj)) configureSegmentControls(obj);
    obj.setCoords?.();
  }

  function isSegmentObject(obj) {
    return !!(obj && obj.type === 'line' && ['line', 'arrow'].includes(shapeType(obj)));
  }

  function segmentSceneEndpoints(obj) {
    const Fabric = f();
    const points = obj.calcLinePoints();
    const matrix = obj.calcTransformMatrix();
    return {
      start: Fabric.util.transformPoint(new Fabric.Point(points.x1, points.y1), matrix),
      end: Fabric.util.transformPoint(new Fabric.Point(points.x2, points.y2), matrix)
    };
  }

  function setSegmentSceneEndpoints(obj, start, end) {
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const length = Math.max(4, Math.hypot(dx, dy));
    const center = {
      x: (start.x + end.x) / 2,
      y: (start.y + end.y) / 2
    };
    obj.set({
      originX: 'center',
      originY: 'center',
      scaleX: 1,
      scaleY: 1,
      skewX: 0,
      skewY: 0,
      flipX: false,
      flipY: false
    });
    obj.set({ x1: -length / 2, y1: 0, x2: length / 2, y2: 0 });
    obj.set({
      left: center.x,
      top: center.y,
      angle: Math.atan2(dy, dx) * 180 / Math.PI
    });
    obj.dirty = true;
    obj.setCoords?.();
  }

  function segmentControlPosition(endpoint) {
    return function (_dimensions, finalMatrix, obj) {
      const Fabric = f();
      const points = obj.calcLinePoints();
      const point = endpoint === 'start'
        ? new Fabric.Point(points.x1, points.y1)
        : new Fabric.Point(points.x2, points.y2);
      return Fabric.util.transformPoint(point, finalMatrix);
    };
  }

  function segmentControlAction(endpoint) {
    return function (_eventData, transform, x, y) {
      const Fabric = f();
      const obj = transform.target;
      const endpoints = segmentSceneEndpoints(obj);
      const dragged = new Fabric.Point(x, y);
      setSegmentSceneEndpoints(
        obj,
        endpoint === 'start' ? dragged : endpoints.start,
        endpoint === 'end' ? dragged : endpoints.end
      );
      if (obj.canvas) {
        obj.canvas.__asmInteractionDirty = true;
        obj.canvas.requestRenderAll();
        updateObjectToolbar(obj, obj.canvas);
      }
      return true;
    };
  }

  function renderSegmentControl(ctx, left, top, styleOverride, obj) {
    ctx.save();
    ctx.translate(left, top);
    ctx.beginPath();
    ctx.arc(0, 0, (styleOverride?.cornerSize || obj?.cornerSize || 8) / 2, 0, Math.PI * 2);
    ctx.fillStyle = '#1d8f83';
    ctx.fill();
    ctx.restore();
  }

  function configureSegmentControls(obj) {
    const Fabric = f();
    if (!obj.__asmSegmentNormalized) {
      const endpoints = segmentSceneEndpoints(obj);
      setSegmentSceneEndpoints(obj, endpoints.start, endpoints.end);
      Object.defineProperty(obj, '__asmSegmentNormalized', { value: true, configurable: true });
    }
    obj.set({ hasBorders: false, padding: 0 });
    if (!obj.__asmSegmentHitTestInstalled) {
      obj.containsPoint = function (point, _lines, absolute) {
        const Fabric = f();
        const scenePoint = !absolute && this.group
          ? Fabric.util.transformPoint(point, this.group.calcTransformMatrix())
          : !absolute && this.canvas
            ? Fabric.util.transformPoint(point, Fabric.util.invertTransform(this.canvas.viewportTransform)) : point;
        return segmentContainsScenePoint(this, scenePoint);
      };
      Object.defineProperty(obj, '__asmSegmentHitTestInstalled', { value: true });
    }
    obj.controls = {
      start: new Fabric.Control({
        positionHandler: segmentControlPosition('start'),
        actionHandler: segmentControlAction('start'),
        actionName: 'modifySegment',
        cursorStyle: 'crosshair',
        render: renderSegmentControl,
        cornerSize: 8,
        touchSizeX: 18 * obj.cornerSize / 8,
        touchSizeY: 18 * obj.cornerSize / 8
      }),
      end: new Fabric.Control({
        positionHandler: segmentControlPosition('end'),
        actionHandler: segmentControlAction('end'),
        actionName: 'modifySegment',
        cursorStyle: 'crosshair',
        render: renderSegmentControl,
        cornerSize: 8,
        touchSizeX: 18 * obj.cornerSize / 8,
        touchSizeY: 18 * obj.cornerSize / 8
      })
    };
    if (shapeType(obj) === 'arrow') installArrowRenderer(obj);
  }

  function arrowHeadGeometry(obj) {
      const points = obj.calcLinePoints();
      const size = Math.max(6, Math.min(80, Number(obj.arrowHeadSize) || 24));
      const style = ['open', 'triangle', 'diamond', 'circle'].includes(obj.arrowHeadStyle)
        ? obj.arrowHeadStyle
        : 'open';
      const angle = Math.atan2(points.y2 - points.y1, points.x2 - points.x1);
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const point = (back, side = 0) => ({
        x: points.x2 - cos * back - sin * side,
        y: points.y2 - sin * back + cos * side
      });
      const tip = point(0, 0);
      const upper = point(size, size * 0.52);
      const lower = point(size, -size * 0.52);
      return { points, size, style, cos, sin, point, tip, upper, lower };
  }

  function segmentContainsScenePoint(obj, scenePoint) {
    const Fabric = f(), canvas = obj.canvas, vpt = canvas?.viewportTransform || [1, 0, 0, 1, 0, 0];
    const box = canvas?.upperCanvasEl?.getBoundingClientRect();
    const rx = box?.width && canvas.width ? box.width / canvas.width : 1;
    const ry = box?.height && canvas.height ? box.height / canvas.height : 1;
    const screen = point => {
      const p = Fabric.util.transformPoint(point, vpt);
      return { x: p.x * rx, y: p.y * ry };
    };
    const matrix = obj.calcTransformMatrix(), project = point => screen(Fabric.util.transformPoint(point, matrix));
    const hit = screen(scenePoint), geometry = arrowHeadGeometry(obj), { points, style, size, point } = geometry;
    const distance = (p, a, b) => {
      const dx = b.x - a.x, dy = b.y - a.y, length = dx * dx + dy * dy;
      const t = length ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / length)) : 0;
      return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
    };
    const origin = project({ x: 0, y: 0 }), normal = project({ x: -geometry.sin, y: geometry.cos });
    const halfStroke = Math.max(.25, Number(obj.strokeWidth) / 2 || .5) * Math.hypot(normal.x - origin.x, normal.y - origin.y);
    // Work in displayed CSS pixels: the extra two pixels stay useful at any zoom.
    if (distance(hit, project({ x: points.x1, y: points.y1 }), project({ x: points.x2, y: points.y2 })) <= halfStroke + 2) return true;
    if (shapeType(obj) !== 'arrow') return false;
    // Sample the circle in local coordinates before transforming, so scaled
    // groups remain elliptical. Polygon heads use the exact rendered vertices.
    const vertices = style === 'circle'
      ? Array.from({ length: 48 }, (_, i) => point(size * .34 + Math.cos(i * Math.PI / 24) * size * .34, Math.sin(i * Math.PI / 24) * size * .34))
      : style === 'diamond' ? [geometry.tip, geometry.upper, point(size * 1.35), geometry.lower]
        : [geometry.tip, geometry.upper, geometry.lower];
    const polygon = vertices.map(project), padding = 2 + (style === 'open' ? halfStroke : 0);
    let inside = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
      const a = polygon[j], b = polygon[i];
      if (distance(hit, a, b) <= padding) return true;
      if ((a.y > hit.y) !== (b.y > hit.y) && hit.x < (b.x - a.x) * (hit.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
    }
    return inside;
  }

  function installArrowRenderer(obj) {
    if (obj.__asmArrowRendererInstalled) return;
    obj._render = function (ctx) {
      const Fabric = f();
      const { points, size, style, cos, sin, point, tip, upper, lower } = arrowHeadGeometry(this);
      // 實心箭頭的線身停在頭部後緣；裁切也會截掉 round/square 線帽，
      // 避免粗線穿過尖端。只裁切繪製，不改動選取端點或儲存幾何。
      ctx.save();
      if (style !== 'open') {
        const back = style === 'triangle' ? size : style === 'diamond' ? size * 1.35 : size * 0.68;
        const rear = point(back);
        const extent = (Math.hypot(points.x2 - points.x1, points.y2 - points.y1) + size + (Number(this.strokeWidth) || 1)) * 4;
        ctx.beginPath();
        ctx.moveTo(rear.x - sin * extent, rear.y + cos * extent);
        ctx.lineTo(rear.x + sin * extent, rear.y - cos * extent);
        ctx.lineTo(rear.x + sin * extent - cos * extent, rear.y - cos * extent - sin * extent);
        ctx.lineTo(rear.x - sin * extent - cos * extent, rear.y + cos * extent - sin * extent);
        ctx.closePath();
        ctx.clip();
      }
      Fabric.Line.prototype._render.call(this, ctx);
      ctx.restore();
      ctx.save();
      ctx.beginPath();
      ctx.lineWidth = Math.max(0.5, Number(this.strokeWidth) || 1);
      ctx.lineCap = this.strokeLineCap || 'round';
      ctx.lineJoin = this.strokeLineJoin || 'round';
      ctx.strokeStyle = this.stroke || '#344247';
      ctx.fillStyle = this.stroke || '#344247';
      if (style === 'open') {
        ctx.moveTo(upper.x, upper.y);
        ctx.lineTo(tip.x, tip.y);
        ctx.lineTo(lower.x, lower.y);
        ctx.stroke();
      } else if (style === 'triangle') {
        ctx.moveTo(tip.x, tip.y);
        ctx.lineTo(upper.x, upper.y);
        ctx.lineTo(lower.x, lower.y);
        ctx.closePath();
        ctx.fill();
      } else if (style === 'diamond') {
        const rear = point(size * 1.35, 0);
        ctx.moveTo(tip.x, tip.y);
        ctx.lineTo(upper.x, upper.y);
        ctx.lineTo(rear.x, rear.y);
        ctx.lineTo(lower.x, lower.y);
        ctx.closePath();
        ctx.fill();
      } else {
        const center = point(size * 0.34, 0);
        ctx.arc(center.x, center.y, size * 0.34, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    };
    Object.defineProperty(obj, '__asmArrowRendererInstalled', { value: true, configurable: true });
  }

  // -----------------------------------------------------------------------------
  // Fabric 物件幾何與控制點
  // 統一套用可選取性、等比例縮放與線段端點控制，確保序列化前的幾何表示可預期。
  // -----------------------------------------------------------------------------
  function configureObject(obj) {
    sanitizeFabricTextBaseline(obj);
    const animation = normalizeAnimationSettings(obj);
    const textWidthMode = isTextObject(obj) ? inferTextWidthMode(obj) : null;
    configureSelectionControls(obj);
    obj.set({
      lockScalingFlip: true,
      strokeUniform: true,
      cursorDelay: 500,
      cursorDuration: 500,
      compositionColor: '#1d8f83',
      objectCaching: isShapeObject(obj) ? false : !isTextObject(obj),
      noScaleCache: isShapeObject(obj) ? false : obj.noScaleCache,
      ...animation,
      ttsObjectId: obj.ttsObjectId || randomId(),
      ...normalizeTtsObjectFields(obj),
      fragmentProxyId: obj.fragmentProxyId || randomId(),
      layerIndex: Number.isFinite(Number(obj.layerIndex)) ? Number(obj.layerIndex) : FABRIC_LAYER_INDEX,
      cornerRadius: Number.isFinite(Number(obj.cornerRadius)) ? Math.max(0, Number(obj.cornerRadius)) : (Number(obj.rx) || 0)
    });
    if (isTextObject(obj)) {
      obj.set({ asmGraphemeVersion: 2, asmTextWidthMode: textWidthMode });
      if (!obj.__asmCaretDoubleClick) {
        obj.off('mousedblclick', obj.doubleClickHandler);
        obj.on('mousedblclick', ({ e }) => placeTextCaret(obj, e));
        obj.__asmCaretDoubleClick = true;
      }
    }
    if (obj.asmInlineScripts && isTextObject(obj)) {
      if (!obj.asmInlineScriptBaseStyles) {
        obj.asmInlineScriptBaseStyles = window.ASMInlineScripts.copyStyles(obj.styles);
      }
      applyInlineScripts(obj);
    }
    if (shapeType(obj) === 'arrow') {
      obj.set({
        arrowHeadSize: Math.max(6, Math.min(80, Number(obj.arrowHeadSize) || 24)),
        arrowHeadStyle: ['open', 'triangle', 'diamond', 'circle'].includes(obj.arrowHeadStyle) ? obj.arrowHeadStyle : 'open'
      });
    }
  }

  function blockRevealNavigationWhileEditing(canvas) {
    if (!canvas || !canvas.upperCanvasEl) return;
    ['pointerdown', 'pointermove', 'pointerup', 'touchstart', 'touchmove', 'touchend'].forEach(type => {
      canvas.upperCanvasEl.addEventListener(type, event => {
        if (document.body.classList.contains('asm-edit-mode')) event.stopPropagation();
      });
    });
  }

  function placeTextCaret(object, event) {
    if (!isTextObject(object) || object.editable === false || !event
      || event.shiftKey || event.ctrlKey || event.metaKey) return;
    object.enterEditing(event);
    const index = object.getSelectionStartFromPointer(event);
    object.selectionStart = object.selectionEnd = index;
    object._fireSelectionChanged();
    object._updateTextarea();
    object.hiddenTextarea?.focus({ preventScroll: true });
    refreshEditingTextCursor(object);
  }

  function selectObjectInsideGroup(event) {
    if (!document.body.classList.contains('asm-edit-mode') || isOverviewEditing()
      || event.shiftKey || event.ctrlKey || event.metaKey
      || !event.target.closest?.('.slide-widget, .upper-canvas, .lower-canvas, .fabric-host')) return false;
    const { canvas, items } = selectedAlignmentItems();
    if (!canvas || items.length < 2) return false;
    // findTarget normally returns the ActiveSelection itself. Hit-test real
    // scene objects instead; their full matrices include any selection transform.
    const objects = canvas.getObjects().filter(object => object.selectable !== false && object.evented !== false)
      .sort((a, b) => fabricZIndex(a) - fabricZIndex(b));
    const object = fabricObjectBoundsAtPoint(event, canvas, objects);
    const widget = widgetElementAtPoint(event);
    const hitWidget = widget && (!object || widgetZIndex(widget) > fabricZIndex(object));
    if (!object && !widget) return false;
    clearStructureCellSelection();
    canvas.discardActiveObject();
    textSelection = null;
    clearWidgetSelection();
    if (hitWidget) {
      selectWidget(widget.dataset.widgetId);
      const cell = structureCellFromEvent(event, widget);
      if (cell && widget.classList.contains('structure-widget')) openStructureInlineEditor(widget, cell, event);
      else if (getWidget(widget.dataset.widgetId).widget?.type === 'code') openCodeEditorModal();
    } else {
      canvas.setActiveObject(object);
      placeTextCaret(object, event);
      updateObjectToolbar(object, canvas);
    }
    canvas.requestRenderAll();
    return true;
  }

  function keepShapeStrokeUniform(obj, canvas) {
    if (!isShapeObject(obj)) return;
    obj.set({ strokeUniform: true, objectCaching: false, noScaleCache: false });
    obj.dirty = true;
    if (canvas) canvas.requestRenderAll();
  }

  function constrainFabricMoveWithShift(event) {
    const obj = event?.target;
    if (!obj || !event?.e?.shiftKey) {
      if (obj) obj.__asmShiftLockAxis = null;
      return;
    }
    const origin = obj.__asmMoveOrigin || {
      left: obj.left || 0,
      top: obj.top || 0
    };
    const dx = (obj.left || 0) - origin.left;
    const dy = (obj.top || 0) - origin.top;
    if (!obj.__asmShiftLockAxis && Math.abs(dx) + Math.abs(dy) >= 2) {
      obj.__asmShiftLockAxis = Math.abs(dx) >= Math.abs(dy) ? 'horizontal' : 'vertical';
    }
    if (obj.__asmShiftLockAxis === 'horizontal') obj.set('top', origin.top);
    if (obj.__asmShiftLockAxis === 'vertical') obj.set('left', origin.left);
    obj.setCoords();
  }

  function normalizeShapeGeometry(obj, canvas) {
    if (!isShapeObject(obj)) return;
    if (obj.type === 'line' || obj.type === 'path') return;
    const scaleX = Number.isFinite(obj.scaleX) ? obj.scaleX : 1;
    const scaleY = Number.isFinite(obj.scaleY) ? obj.scaleY : 1;
    if (Math.abs(Math.abs(scaleX) - 1) < 0.001 && Math.abs(Math.abs(scaleY) - 1) < 0.001) return;
    if (obj.type === 'circle' && Math.abs(Math.abs(scaleX) - Math.abs(scaleY)) > 0.001) return;
    const center = obj.getCenterPoint();
    if (obj.type === 'circle') {
      obj.set({ radius: Math.max(2, (Number(obj.radius) || 2) * Math.abs(scaleX)) });
    } else {
      obj.set({
        width: Math.max(4, (Number(obj.width) || 4) * Math.abs(scaleX)),
        height: Math.max(4, (Number(obj.height) || 4) * Math.abs(scaleY))
      });
    }
    obj.set({ scaleX: Math.sign(scaleX) || 1, scaleY: Math.sign(scaleY) || 1 });
    obj.setPositionByOrigin(center, 'center', 'center');
    obj.setCoords();
    obj.dirty = true;
    if (canvas) canvas.requestRenderAll();
  }

  function syncRevealPreservingPosition() {
    if (!revealReady || !reveal) return;
    const indices = reveal.getIndices ? reveal.getIndices() : { h: currentH, v: currentV };
    reveal.sync();
    if (!indices || !Number.isFinite(indices.h)) return;
    const v = Number.isFinite(indices.v) ? indices.v : 0;
    if (Number.isFinite(indices.f)) reveal.slide(indices.h, v, indices.f);
    else reveal.slide(indices.h, v);
  }

  function fabricAnimationState(obj) {
    const properties = [
      'left', 'top', 'width', 'height', 'scaleX', 'scaleY', 'angle', 'opacity',
      'strokeWidth', 'rx', 'ry', 'radius', 'fontSize'
    ];
    const numeric = properties.reduce((state, property) => {
      if (Number.isFinite(Number(obj[property]))) state[property] = Number(obj[property]);
      return state;
    }, {});
    const colors = ['fill', 'stroke', 'backgroundColor', 'textBackgroundColor'].reduce((state, property) => {
      if (typeof obj[property] === 'string') state[property] = obj[property];
      return state;
    }, {});
    return { numeric, colors };
  }

  function interpolateFabricColor(from, to, progress) {
    const Fabric = f();
    if (!Fabric?.Color || typeof from !== 'string' || typeof to !== 'string') return to;
    const start = new Fabric.Color(from).getSource();
    const end = new Fabric.Color(to).getSource();
    return `rgba(${start.map((value, index) => {
      const next = value + ((end[index] - value) * progress);
      return index < 3 ? Math.round(next) : Math.round(next * 1000) / 1000;
    }).join(',')})`;
  }

  function applyFabricAnimationState(obj, from, to, progress) {
    const patch = {};
    Object.keys(to.numeric).forEach(property => {
      patch[property] = Number.isFinite(from.numeric[property])
        ? from.numeric[property] + ((to.numeric[property] - from.numeric[property]) * progress)
        : to.numeric[property];
    });
    Object.keys(to.colors).forEach(property => {
      patch[property] = from.colors[property]
        ? interpolateFabricColor(from.colors[property], to.colors[property], progress)
        : to.colors[property];
    });
    obj.set(patch);
    obj.setCoords();
    obj.dirty = true;
  }

  // -----------------------------------------------------------------------------
  // Reveal 自動轉場協調
  // Fabric、code 與 structure 各自建立過渡層；任何中斷都必須清掉 ghost 與暫存樣式，再回到目的頁的正式 DOM。
  // -----------------------------------------------------------------------------
  function finishFabricAutoAnimation() {
    if (!activeFabricAutoAnimation) return;
    cancelAnimationFrame(activeFabricAutoAnimation.frame);
    const canvases = new Set();
    activeFabricAutoAnimation.targets.forEach(({ canvas, object, final }) => {
      applyFabricAnimationState(object, final, final, 1);
      canvases.add(canvas);
    });
    canvases.forEach(canvas => canvas.requestRenderAll());
    activeFabricAutoAnimation = null;
  }

  function finishCodeAutoAnimation() {
    if (!activeCodeAutoAnimation) return;
    cancelAnimationFrame(activeCodeAutoAnimation.frame);
    activeCodeAutoAnimation.targets.forEach(({ el, widget, finalScroll }) => {
      setCodeAutoAnimationBox(el, widget);
      const pre = el.querySelector('pre');
      if (pre) {
        pre.scrollTop = Number.isFinite(finalScroll) ? finalScroll : codeFocusScrollTop(el, widget);
      }
      el.style.removeProperty('visibility');
      delete el.dataset.codeAutoAnimating;
    });
    activeCodeAutoAnimation = null;
  }

  function restoreStructureAutoAnimationBox(el, widget) {
    if (!el || !widget) return;
    ['left', 'top', 'width', 'height', 'transform', 'transition', 'visibility'].forEach(property => {
      el.style.removeProperty(property);
    });
    el.style.left = `${widget.x}px`;
    el.style.top = `${widget.y}px`;
    el.style.width = `${widget.w}px`;
    el.style.height = `${widget.h}px`;
    const content = el.querySelector('.structure-content');
    if (content) {
      content.style.width = `${widget.w}px`;
      content.style.height = `${widget.h}px`;
    }
    delete el.dataset.structureAutoAnimating;
  }

  function setStructureAutoAnimationPosition(el, x, y) {
    el.style.setProperty('left', `${x}px`, 'important');
    el.style.setProperty('top', `${y}px`, 'important');
  }

  function clearStructurePartStyles(parts = []) {
    parts.forEach(({ element }) => {
      ['opacity', 'clip-path', 'stroke-dasharray', 'stroke-dashoffset', 'transition', 'translate', 'transform-box', 'transform-origin']
        .forEach(property => element.style.removeProperty(property));
    });
  }

  function restoreStructureFrameTargets(frames = []) {
    frames.forEach(frame => frame.element.setAttribute(frame.attribute, String(frame.final)));
  }

  function cleanupStructureRemovedParts(parts = [], viewport = null) {
    parts.forEach(part => part.element.remove());
    if (viewport?.svg) viewport.svg.style.overflow = viewport.overflow;
  }

  function finishStructureAutoAnimation() {
    if (!activeStructureAutoAnimation) return;
    cancelAnimationFrame(activeStructureAutoAnimation.frame);
    activeStructureAutoAnimation.targets.forEach(({ el, widget, parts, removedParts, frames, colors, viewport }) => {
      clearStructurePartStyles(parts);
      clearStructureColorStyles(colors);
      cleanupStructureRemovedParts(removedParts, viewport);
      restoreStructureFrameTargets(frames);
      restoreStructureAutoAnimationBox(el, widget);
    });
    activeStructureAutoAnimation = null;
  }

  function disableRevealStructureAnimation(el, widget) {
    if (!el || !widget) return;
    [el, ...el.querySelectorAll('[data-auto-animate-target]')].forEach(node => {
      node.removeAttribute('data-auto-animate-target');
      node.style.removeProperty('transform');
      node.style.removeProperty('transition');
    });
    el.style.setProperty('left', `${widget.x}px`, 'important');
    el.style.setProperty('top', `${widget.y}px`, 'important');
    el.style.setProperty('width', `${widget.w}px`, 'important');
    el.style.setProperty('height', `${widget.h}px`, 'important');
    el.style.setProperty('transform', 'none', 'important');
    el.style.setProperty('transition', 'none', 'important');
  }

  // -----------------------------------------------------------------------------
  // structure 換色過渡：兩頁裡同一格（陣列 index、矩陣／表格行列、樹節點 id、樹邊起訖）
  // 配對後，逐一比對子元素的 fill／stroke，顏色不同就在過渡時間內漸變。
  // highlight／focus／point／mark 標記在另一層，用 id 配對：兩頁都有就漸變顏色，
  // 新出現的就淡入。動畫中用 inline style 蓋過屬性，結束時移除，回到新頁原本的值。
  // -----------------------------------------------------------------------------
  const STRUCTURE_COLOR_PROPERTIES = ['fill', 'stroke'];
  let structureColorParser = null;

  function parseStructureColor(value) {
    const text = String(value || '').trim();
    if (!text || /^(none|transparent|inherit|currentcolor)$/i.test(text) || /^url\(/i.test(text)) return null;
    structureColorParser ||= document.createElement('canvas').getContext('2d');
    const ctx = structureColorParser;
    ctx.fillStyle = '#010203';
    ctx.fillStyle = text;
    const first = ctx.fillStyle;
    ctx.fillStyle = '#030201';
    ctx.fillStyle = text;
    if (ctx.fillStyle !== first) return null;
    const hex = first.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
    if (hex) return [parseInt(hex[1], 16), parseInt(hex[2], 16), parseInt(hex[3], 16), 1];
    const rgba = first.match(/^rgba?\(([^)]+)\)$/i);
    if (!rgba) return null;
    const parts = rgba[1].split(',').map(part => Number(part.trim()));
    return parts.length >= 3 && parts.every(Number.isFinite) ? [parts[0], parts[1], parts[2], parts[3] ?? 1] : null;
  }

  const STRUCTURE_MARKER_SELECTOR = '[id^="highlight-"], [id^="focus-"], [id^="point-"], [id^="mark-"]';

  function structureColorKey(element) {
    const data = element.dataset || {};
    if (element.matches(STRUCTURE_MARKER_SELECTOR)) return `marker:${element.id}`;
    if (element.classList.contains('tree-node')) return `node:${data.treeNodeId || ''}`;
    if (element.classList.contains('tree-edge')) return `edge:${data.treeEdgeFrom || ''}>${data.treeEdgeTo || ''}`;
    if (data.matrixRow != null && data.matrixColumn != null) return `cell:${data.matrixRow},${data.matrixColumn}`;
    if (data.structureItemIndex != null) return `item:${data.structureItemIndex}`;
    return '';
  }

  function structureColorItems(svg) {
    const map = new Map();
    if (!svg) return map;
    const candidates = Array.from(svg.querySelectorAll(`.tree-node, .tree-edge, [data-structure-item-index], [data-matrix-row], ${STRUCTURE_MARKER_SELECTOR}`));
    candidates
      .filter(candidate => !candidates.some(other => other !== candidate && other.contains(candidate)))
      .forEach(element => {
        const key = structureColorKey(element);
        if (key && !map.has(key)) map.set(key, element);
      });
    return map;
  }

  function structureColorTargets(el, sourceEl, source, widget) {
    if (!el || !sourceEl || (source.structureMode || 'normal') !== (widget.structureMode || 'normal')) return [];
    const toItems = structureColorItems(el.querySelector('.structure-content svg'));
    const fromItems = structureColorItems(sourceEl.querySelector('.structure-content svg'));
    const targets = [];
    toItems.forEach((element, key) => {
      const sourceElement = fromItems.get(key);
      if (!sourceElement) {
        if (key.startsWith('marker:')) targets.push({ element, property: 'opacity', start: [0, 0, 0, 0], final: [0, 0, 0, 1] });
        return;
      }
      const toNodes = [element, ...element.querySelectorAll('*')];
      const fromNodes = [sourceElement, ...sourceElement.querySelectorAll('*')];
      toNodes.forEach((node, index) => {
        const from = fromNodes[index];
        if (!from || from.tagName !== node.tagName) return;
        STRUCTURE_COLOR_PROPERTIES.forEach(property => {
          const start = parseStructureColor(from.getAttribute(property));
          const final = parseStructureColor(node.getAttribute(property));
          if (!start || !final || start.every((value, i) => Math.abs(value - final[i]) < 0.001)) return;
          targets.push({ element: node, property, start, final });
        });
      });
    });
    return targets;
  }

  function setStructureColorProgress(colors, progress) {
    const value = Math.max(0, Math.min(1, progress));
    colors.forEach(({ element, property, start, final }) => {
      const [r, g, b, a] = start.map((channel, i) => channel + ((final[i] - channel) * value));
      if (property === 'opacity') element.style.setProperty('opacity', String(+a.toFixed(3)));
      else element.style.setProperty(property, `rgba(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}, ${+a.toFixed(3)})`);
    });
  }

  function clearStructureColorStyles(colors = []) {
    colors.forEach(({ element, property }) => element.style.removeProperty(property));
  }

  function structureSourceState(widget) {
    const mode = widget?.structureMode || 'normal';
    const values = linearStructureValues(widget?.content);
    const matrixRows = mode === 'table'
      ? normalizeTableData(widget?.tableData, widget?.content)
      : (mode === 'matrix' ? matrixStructureRows(widget?.content) : []);
    const tree = mode === 'binary_tree' ? normalizeTreeData(widget?.treeData, widget?.content) : { nodes: [], edges: [] };
    return {
      mode,
      valueCount: Math.max(1, values.length),
      matrixRows: matrixRows.length,
      matrixColumns: matrixRows.length ? Math.max(1, ...matrixRows.map(row => row.length)) : 0,
      treeNodeIds: new Set(tree.nodes.map(node => String(node.id))),
      treeEdgeIds: new Set(tree.edges.map(edge => `${edge.from}>${edge.to}`))
    };
  }

  function structureAnimationParts(el, sourceEl, source, widget) {
    const svg = el?.querySelector('.structure-content svg');
    if (!svg) return [];
    const sourceState = structureSourceState(source);
    const sameMode = sourceState.mode === (widget.structureMode || 'normal');
    const candidates = Array.from(svg.querySelectorAll('.tree-node, [data-structure-item-index]'));
    const items = candidates.filter(candidate => !candidates.some(other => other !== candidate && other.contains(candidate)));
    const itemSet = new Set(items);
    const parts = items.reduce((result, element, index) => {
      const treeDepth = Number(element.dataset.treeDepth);
      const itemIndex = Number(element.dataset.structureItemIndex);
      const matrixRow = Number(element.dataset.matrixRow);
      const matrixColumn = Number(element.dataset.matrixColumn);
      const treeNodeId = String(element.dataset.treeNodeId || '');
      const existed = sameMode && (element.classList.contains('tree-node')
        ? sourceState.treeNodeIds.has(treeNodeId)
        : (sourceState.mode === 'matrix' || sourceState.mode === 'table'
          ? matrixRow < sourceState.matrixRows && matrixColumn < sourceState.matrixColumns
          : itemIndex < sourceState.valueCount));
      if (existed) return result;
      result.push({
        element,
        kind: element.classList.contains('tree-node') ? 'tree-node' : 'item',
        order: Number.isFinite(treeDepth) ? treeDepth * 2 : (Number.isFinite(itemIndex) ? itemIndex : index)
      });
      return result;
    }, []);
    const edges = Array.from(svg.querySelectorAll('.tree-edge, line, path, polyline')).filter(element => {
      if (element.closest('defs')) return false;
      return !items.some(item => item === element || item.contains(element)) && !itemSet.has(element);
    });
    const sourceEdgeCount = sourceEl
      ? Array.from(sourceEl.querySelectorAll('.tree-edge, line, path, polyline')).filter(element => (
        !element.closest('defs') && !element.closest('.tree-node, [data-structure-item-index]')
      )).length
      : 0;
    edges.forEach((element, index) => {
      const edgeId = `${element.dataset.treeEdgeFrom || ''}>${element.dataset.treeEdgeTo || ''}`;
      const existed = sameMode && (element.classList.contains('tree-edge')
        ? sourceState.treeEdgeIds.has(edgeId)
        : index < sourceEdgeCount);
      if (existed) return;
      parts.push({ element, kind: 'edge', order: index + 0.5 });
    });
    if (!parts.length && !sameMode) {
      const root = svg.querySelector('[data-slide-structure]');
      if (root) parts.push({ element: root, kind: 'item', order: 0 });
    }
    return parts;
  }

  function appendStructureRemovedGhost(destinationRoot, sourceElement, kind, order) {
    if (!destinationRoot || !sourceElement) return null;
    const clone = sourceElement.cloneNode(true);
    clone.removeAttribute('id');
    clone.querySelectorAll('[id]').forEach(element => element.removeAttribute('id'));
    clone.setAttribute('data-structure-removed-ghost', 'true');
    clone.style.pointerEvents = 'none';
    if (kind === 'edge') {
      const firstNode = destinationRoot.querySelector('.tree-node, [data-structure-item-index]');
      if (firstNode) destinationRoot.insertBefore(clone, firstNode);
      else destinationRoot.appendChild(clone);
    } else {
      destinationRoot.appendChild(clone);
    }
    return { element: clone, kind, order };
  }

  function structureRemovedParts(sourceEl, el, source, widget) {
    if (!sourceEl || !el || source.structureMode !== widget.structureMode) return [];
    const destinationRoot = el.querySelector('[data-slide-structure]');
    if (!destinationRoot) return [];
    const destinationState = structureSourceState(widget);
    const sourceCandidates = Array.from(sourceEl.querySelectorAll('.tree-node, [data-structure-item-index]'));
    const sourceItems = sourceCandidates.filter(candidate => (
      !sourceCandidates.some(other => other !== candidate && other.contains(candidate))
    ));
    const removed = [];
    sourceItems.forEach((element, index) => {
      const itemIndex = Number(element.dataset.structureItemIndex);
      const matrixRow = Number(element.dataset.matrixRow);
      const matrixColumn = Number(element.dataset.matrixColumn);
      const treeNodeId = String(element.dataset.treeNodeId || '');
      const stillExists = element.classList.contains('tree-node')
        ? destinationState.treeNodeIds.has(treeNodeId)
        : (destinationState.mode === 'matrix' || destinationState.mode === 'table'
          ? matrixRow < destinationState.matrixRows && matrixColumn < destinationState.matrixColumns
          : itemIndex < destinationState.valueCount);
      if (stillExists) return;
      const order = Number.isFinite(Number(element.dataset.treeDepth))
        ? Number(element.dataset.treeDepth) * 2
        : (Number.isFinite(itemIndex) ? itemIndex : index);
      const ghost = appendStructureRemovedGhost(
        destinationRoot,
        element,
        element.classList.contains('tree-node') ? 'tree-node' : 'item',
        order
      );
      if (ghost) removed.push(ghost);
      if (!element.classList.contains('tree-node') && element.id) {
        const indexElement = sourceEl.querySelector(`#${CSS.escape(`${element.id}-index`)}`);
        const indexGhost = appendStructureRemovedGhost(destinationRoot, indexElement, 'item', order);
        if (indexGhost) removed.push(indexGhost);
      }
    });

    const sourceEdges = Array.from(sourceEl.querySelectorAll('.tree-edge, line, path, polyline')).filter(element => (
      !element.closest('defs') && !element.closest('.tree-node, [data-structure-item-index]')
    ));
    const destinationEdges = Array.from(el.querySelectorAll('.tree-edge, line, path, polyline')).filter(element => (
      !element.closest('defs') && !element.closest('.tree-node, [data-structure-item-index]')
    ));
    sourceEdges.forEach((element, index) => {
      const edgeId = `${element.dataset.treeEdgeFrom || ''}>${element.dataset.treeEdgeTo || ''}`;
      const stillExists = element.classList.contains('tree-edge')
        ? destinationState.treeEdgeIds.has(edgeId)
        : index < destinationEdges.length;
      if (stillExists) return;
      const ghost = appendStructureRemovedGhost(destinationRoot, element, 'edge', index + 0.5);
      if (ghost) removed.push(ghost);
    });
    return removed;
  }

  function prepareStructureAnimationViewport(el, removedParts) {
    if (!removedParts.length) return null;
    const svg = el.querySelector('.structure-content svg');
    if (!svg) return null;
    const viewport = { svg, overflow: svg.style.overflow };
    svg.style.overflow = 'visible';
    return viewport;
  }

  function structureFrameTargets(el, sourceEl, source, widget) {
    if (!el || !sourceEl || source.structureMode !== widget.structureMode) return [];
    const definitions = [
      ['.outerframe-bg', ['x', 'y', 'width', 'height']],
      ['.outerframe-nb', ['x', 'y', 'width', 'height']],
      ['.outerframe-label', ['x', 'y']]
    ];
    return definitions.flatMap(([selector, attributes]) => {
      const element = el.querySelector(selector);
      const sourceElement = sourceEl.querySelector(selector);
      if (!element || !sourceElement) return [];
      return attributes.flatMap(attribute => {
        const start = Number(sourceElement.getAttribute(attribute));
        const final = Number(element.getAttribute(attribute));
        if (!Number.isFinite(start) || !Number.isFinite(final) || Math.abs(start - final) < 0.01) return [];
        return [{ element, attribute, start, final }];
      });
    });
  }

  function setStructureFrameProgress(frames, progress) {
    const value = Math.max(0, Math.min(1, progress));
    const eased = 1 - Math.pow(1 - value, 3);
    frames.forEach(frame => {
      frame.element.setAttribute(frame.attribute, String(frame.start + ((frame.final - frame.start) * eased)));
    });
  }

  function setStructurePartProgress(part, progress) {
    const value = Math.max(0, Math.min(1, progress));
    const eased = 1 - Math.pow(1 - value, 3);
    part.element.style.opacity = String(Math.min(1, eased * 1.5));
    part.element.style.setProperty('transform-box', 'fill-box');
    part.element.style.setProperty('transform-origin', 'center');
    part.element.style.translate = `0 ${(1 - eased) * 12}px`;
  }

  function setStructureRemovedPartProgress(part, progress) {
    const value = Math.max(0, Math.min(1, progress));
    const eased = 1 - Math.pow(1 - value, 3);
    part.element.style.opacity = String(1 - eased);
    part.element.style.setProperty('transform-box', 'fill-box');
    part.element.style.setProperty('transform-origin', 'center');
    part.element.style.translate = `0 ${-12 * eased}px`;
    if (part.kind !== 'edge') return;
    if (!Number.isFinite(part.length)) {
      try {
        part.length = Math.max(1, part.element.getTotalLength());
      } catch (error) {
        part.length = 1;
      }
    }
    part.element.style.strokeDasharray = `${part.length} ${part.length}`;
    part.element.style.strokeDashoffset = String(part.length * eased);
  }

  function setCodeAutoAnimationBox(el, box) {
    const keys = { left: 'x', top: 'y', width: 'w', height: 'h' };
    ['left', 'top', 'width', 'height'].forEach(property => {
      el.style.setProperty(property, `${box[keys[property]]}px`, 'important');
    });
    el.style.setProperty('transform', 'none', 'important');
    syncCodeContentBox(el, box);
  }

  function syncCodeContentBox(el, box) {
    if (!el?.classList?.contains('code-widget')) return;
    const frame = el.querySelector('.code-frame');
    const pre = el.querySelector('pre.widget-content');
    if (frame) {
      frame.style.width = `${box.w}px`;
      frame.style.height = `${box.h}px`;
    }
    if (pre) {
      pre.style.width = `${box.w}px`;
      pre.style.height = `${box.h}px`;
    }
  }

  function disableRevealCodeAnimation(el) {
    [el, ...el.querySelectorAll('[data-auto-animate-target]')].forEach(node => {
      node.removeAttribute('data-auto-animate-target');
      node.style.removeProperty('transform');
      node.style.removeProperty('transition');
    });
    el.style.setProperty('transform', 'none', 'important');
    el.style.setProperty('transition', 'none', 'important');
  }

  function resetCodeWidgetRuntimeStyles(el, widget) {
    if (!el || !widget) return;
    disableRevealCodeAnimation(el);
    setCodeAutoAnimationBox(el, widget);
    positionWidgetContent(el, widget);
  }

  function animateCodeAutoTransition(event) {
    finishCodeAutoAnimation();
    const fromSlide = getSlideById(event?.fromSlide?.dataset.slideId);
    const toSlide = getSlideById(event?.toSlide?.dataset.slideId);
    if (!fromSlide || !toSlide) return;
    const fromWidgets = new Map(normalizeWidgets(fromSlide.widgets)
      .filter(widget => widget.type === 'code' && widget.transitionId.trim())
      .map(widget => [widget.transitionId.trim(), widget]));
    const targets = normalizeWidgets(toSlide.widgets).reduce((matches, widget) => {
      const source = widget.type === 'code' && fromWidgets.get(widget.transitionId.trim());
      const el = source && event.toSlide.querySelector(`.code-widget[data-widget-id="${widget.id}"]`);
      if (!source || !el) return matches;
      el.dataset.codeAutoAnimating = 'true';
      el.style.setProperty('visibility', 'hidden', 'important');
      disableRevealCodeAnimation(el);
      const sourceEl = event.fromSlide.querySelector(`.code-widget[data-widget-id="${source.id}"]`);
      resetCodeWidgetRuntimeStyles(sourceEl, source);
      const initialScroll = sourceEl?.querySelector('pre')?.scrollTop || 0;
      setCodeAutoAnimationBox(el, source);
      const pre = el.querySelector('pre');
      if (pre) pre.scrollTop = initialScroll;
      void el.offsetHeight;
      matches.push({ el, source, widget, initialScroll, finalScroll: null });
      return matches;
    }, []);
    document.body.dataset.codeAutoAnimateCount = String(targets.length);
    if (!targets.length) return;

    const duration = Math.max(0, Number(reveal?.getConfig?.().autoAnimateDuration) || 1) * 1000;
    const startedAt = performance.now();
    const animation = { frame: 0, targets };
    activeCodeAutoAnimation = animation;
    const tick = now => {
      if (activeCodeAutoAnimation !== animation) return;
      const elapsed = duration ? Math.min(1, (now - startedAt) / duration) : 1;
      const boxProgress = Math.min(1, elapsed / 0.5);
      const boxEased = 1 - Math.pow(1 - boxProgress, 3);
      const scrollProgress = Math.max(0, Math.min(1, (elapsed - 0.5) / 0.5));
      const scrollEased = Math.pow(scrollProgress, 4);
      targets.forEach(target => {
        const { el, source, widget, initialScroll } = target;
        setCodeAutoAnimationBox(el, {
          x: source.x + ((widget.x - source.x) * boxEased),
          y: source.y + ((widget.y - source.y) * boxEased),
          w: source.w + ((widget.w - source.w) * boxEased),
          h: source.h + ((widget.h - source.h) * boxEased)
        });
        const pre = el.querySelector('pre');
        if (pre) {
          if (scrollProgress > 0 && !Number.isFinite(target.finalScroll)) {
            target.finalScroll = codeFocusScrollTop(el, widget);
          }
          const finalScroll = Number.isFinite(target.finalScroll) ? target.finalScroll : initialScroll;
          pre.scrollTop = initialScroll + ((finalScroll - initialScroll) * scrollEased);
        }
      });
      if (elapsed < 1) animation.frame = requestAnimationFrame(tick);
      else {
        targets.forEach(({ el, widget, finalScroll }) => {
          setCodeAutoAnimationBox(el, widget);
          const pre = el.querySelector('pre');
          if (pre) {
            pre.scrollTop = Number.isFinite(finalScroll) ? finalScroll : codeFocusScrollTop(el, widget);
          }
          el.style.removeProperty('visibility');
          delete el.dataset.codeAutoAnimating;
        });
        activeCodeAutoAnimation = null;
      }
    };
    animation.frame = requestAnimationFrame(now => {
      targets.forEach(({ el }) => el.style.removeProperty('visibility'));
      tick(now);
    });
  }

  function animateStructureAutoTransition(event) {
    finishStructureAutoAnimation();
    const fromSlide = getSlideById(event?.fromSlide?.dataset.slideId);
    const toSlide = getSlideById(event?.toSlide?.dataset.slideId);
    if (!fromSlide || !toSlide) return;
    const fromWidgets = new Map(normalizeWidgets(fromSlide.widgets)
      .filter(widget => isCellGridWidget(widget) && widget.transitionId.trim())
      .map(widget => [widget.transitionId.trim(), widget]));
    const targets = normalizeWidgets(toSlide.widgets).reduce((matches, widget) => {
      if (!isCellGridWidget(widget)) return matches;
      const transitionId = widget.transitionId.trim();
      const source = transitionId && fromWidgets.get(transitionId);
      const el = source && event.toSlide.querySelector(`.structure-widget[data-widget-id="${widget.id}"]`);
      if (!source || !el) return matches;
      const sourceEl = event.fromSlide.querySelector(`.structure-widget[data-widget-id="${source.id}"]`);
      disableRevealStructureAnimation(el, widget);
      el.dataset.structureAutoAnimating = 'true';
      el.style.setProperty('visibility', 'hidden', 'important');
      const parts = structureAnimationParts(el, sourceEl, source, widget);
      const removedParts = structureRemovedParts(sourceEl, el, source, widget);
      const frames = structureFrameTargets(el, sourceEl, source, widget);
      const colors = structureColorTargets(el, sourceEl, source, widget);
      const positionChanged = Math.abs(source.x - widget.x) > 0.01 || Math.abs(source.y - widget.y) > 0.01;
      if (!parts.length && !removedParts.length && !frames.length && !colors.length && !positionChanged) {
        el.style.removeProperty('visibility');
        restoreStructureAutoAnimationBox(el, widget);
        return matches;
      }
      const viewport = prepareStructureAnimationViewport(el, removedParts);
      parts.forEach(part => setStructurePartProgress(part, 0));
      removedParts.forEach(part => setStructureRemovedPartProgress(part, 0));
      setStructureFrameProgress(frames, 0);
      setStructureColorProgress(colors, 0);
      setStructureAutoAnimationPosition(el, source.x, source.y);
      matches.push({ el, source, widget, parts, removedParts, frames, colors, viewport });
      return matches;
    }, []);
    document.body.dataset.structureAutoAnimateCount = String(targets.length);
    document.body.dataset.structureAutoAnimatePartCount = String(targets.reduce((sum, target) => sum + target.parts.length, 0));
    document.body.dataset.structureAutoAnimateRemovedCount = String(targets.reduce((sum, target) => sum + target.removedParts.length, 0));
    document.body.dataset.structureAutoAnimateFrameCount = String(targets.reduce((sum, target) => sum + target.frames.length, 0));
    document.body.dataset.structureAutoAnimateColorCount = String(targets.reduce((sum, target) => sum + target.colors.length, 0));
    document.body.dataset.structureAutoAnimateStyle = 'extend-reveal-and-remove';
    if (!targets.length) return;

    const duration = Math.max(0, Number(reveal?.getConfig?.().autoAnimateDuration) || 1) * 1000;
    const startedAt = performance.now();
    const animation = { frame: 0, targets };
    activeStructureAutoAnimation = animation;
    const tick = now => {
      if (activeStructureAutoAnimation !== animation) return;
      const elapsed = duration ? Math.min(1, (now - startedAt) / duration) : 1;
      const positionProgress = 1 - Math.pow(1 - elapsed, 3);
      targets.forEach(({ el, source, widget, parts, removedParts, frames, colors }) => {
        setStructureColorProgress(colors, positionProgress);
        setStructureAutoAnimationPosition(
          el,
          source.x + ((widget.x - source.x) * positionProgress),
          source.y + ((widget.y - source.y) * positionProgress)
        );
        const frameDelay = removedParts.length ? 0.26 : 0;
        const frameProgress = Math.max(0, Math.min(1, (elapsed - frameDelay) / Math.max(0.01, 1 - frameDelay)));
        setStructureFrameProgress(frames, frameProgress);
        const maxOrder = Math.max(0, ...parts.map(part => part.order));
        parts.forEach(part => {
          const stagger = maxOrder > 0 ? (part.order / maxOrder) * 0.24 : 0;
          const delay = Math.min(0.62, 0.34 + stagger);
          const progress = Math.max(0, Math.min(1, (elapsed - delay) / Math.max(0.01, 1 - delay)));
          setStructurePartProgress(part, progress);
        });
        const maxRemovedOrder = Math.max(0, ...removedParts.map(part => part.order));
        removedParts.forEach(part => {
          const reverseOrder = maxRemovedOrder > 0 ? (maxRemovedOrder - part.order) / maxRemovedOrder : 0;
          const delay = Math.max(0, reverseOrder * 0.1);
          const progress = Math.max(0, Math.min(1, (elapsed - delay) / 0.46));
          setStructureRemovedPartProgress(part, progress);
        });
      });
      if (elapsed < 1) {
        animation.frame = requestAnimationFrame(tick);
        return;
      }
      targets.forEach(({ el, widget, parts, removedParts, frames, colors, viewport }) => {
        clearStructurePartStyles(parts);
        clearStructureColorStyles(colors);
        cleanupStructureRemovedParts(removedParts, viewport);
        restoreStructureFrameTargets(frames);
        restoreStructureAutoAnimationBox(el, widget);
      });
      activeStructureAutoAnimation = null;
    };
    animation.frame = requestAnimationFrame(now => {
      targets.forEach(({ el }) => el.style.removeProperty('visibility'));
      tick(now);
    });
  }

  function animateSlideAutoTransition(event) {
    animateFabricAutoTransition(event);
    animateCodeAutoTransition(event);
    animateStructureAutoTransition(event);
  }

  function animateFabricAutoTransition(event) {
    finishFabricAutoAnimation();
    const fromSlideId = event?.fromSlide?.dataset.slideId;
    const toSlideId = event?.toSlide?.dataset.slideId;
    const fromCanvas = fabricCanvases.get(fromSlideId);
    const toCanvas = fabricCanvases.get(toSlideId);
    if (!fromCanvas || !toCanvas) return;

    const fromObjects = new Map();
    fromCanvas.getObjects().forEach(obj => {
      const id = normalizeAnimationSettings(obj).transitionId.trim();
      if (id && !fromObjects.has(id)) fromObjects.set(id, obj);
    });
    const targets = toCanvas.getObjects().reduce((matches, object) => {
      const id = normalizeAnimationSettings(object).transitionId.trim();
      const source = id && fromObjects.get(id);
      if (!source) return matches;
      const initial = fabricAnimationState(source);
      const final = fabricAnimationState(object);
      applyFabricAnimationState(object, initial, final, 0);
      matches.push({ canvas: toCanvas, object, initial, final });
      return matches;
    }, []);
    document.body.dataset.fabricAutoAnimateCount = String(targets.length);
    if (!targets.length) return;

    const duration = Math.max(0, Number(reveal?.getConfig?.().autoAnimateDuration) || 1) * 1000;
    const startedAt = performance.now();
    const animation = { frame: 0, targets };
    activeFabricAutoAnimation = animation;
    const tick = now => {
      if (activeFabricAutoAnimation !== animation) return;
      const elapsed = duration ? Math.min(1, (now - startedAt) / duration) : 1;
      const eased = 1 - Math.pow(1 - elapsed, 3);
      targets.forEach(({ canvas, object, initial, final }) => {
        applyFabricAnimationState(object, initial, final, eased);
        canvas.requestRenderAll();
      });
      if (elapsed < 1) animation.frame = requestAnimationFrame(tick);
      else activeFabricAutoAnimation = null;
    };
    animation.frame = requestAnimationFrame(tick);
  }

  function syncFabricFragmentProxies(slideId, canvas) {
    const layer = document.querySelector(`.widget-layer[data-slide-id="${slideId}"]`);
    if (!layer || !canvas) return;
    const existing = new Map(Array.from(layer.querySelectorAll('.fabric-fragment-proxy'))
      .map(proxy => [proxy.dataset.fabricProxyId, proxy]));
    let fragmentsChanged = false;
    canvas.getObjects().forEach(obj => {
      configureObject(obj);
      let proxy = existing.get(obj.fragmentProxyId);
      if (!obj.fragmentEnabled) {
        if (proxy) {
          proxy.remove();
          existing.delete(obj.fragmentProxyId);
          fragmentsChanged = true;
        }
        return;
      }
      if (!proxy) {
        proxy = document.createElement('span');
        proxy.className = 'fabric-fragment-proxy';
        layer.appendChild(proxy);
        fragmentsChanged = true;
      }
      const previousIndex = proxy.dataset.fragmentIndex || '';
      proxy.dataset.fabricProxyId = obj.fragmentProxyId;
      applyAnimationAttributes(proxy, obj);
      if (previousIndex !== (proxy.dataset.fragmentIndex || '')) fragmentsChanged = true;
      existing.delete(obj.fragmentProxyId);
    });
    existing.forEach(proxy => {
      proxy.remove();
      fragmentsChanged = true;
    });
    if (fragmentsChanged) syncRevealPreservingPosition();
    refreshFabricFragmentVisibility();
  }

  function refreshFabricFragmentVisibility() {
    const editing = document.body.classList.contains('asm-edit-mode');
    fabricCanvases.forEach((canvas, slideId) => {
      const layer = document.querySelector(`.widget-layer[data-slide-id="${slideId}"]`);
      const proxies = new Map(Array.from(layer?.querySelectorAll('.fabric-fragment-proxy') || [])
        .map(proxy => [proxy.dataset.fabricProxyId, proxy]));
      canvas.getObjects().forEach(obj => {
        const proxy = obj.fragmentEnabled && proxies.get(obj.fragmentProxyId);
        obj.visible = !obj.fragmentEnabled || editing || !!proxy?.classList.contains('visible');
      });
      canvas.requestRenderAll();
    });
  }

  function inferTextWidthMode(obj) {
    if (obj?.asmTextWidthMode === 'fixed' || obj?.asmTextWidthMode === 'auto') {
      return obj.asmTextWidthMode;
    }
    const sourceLines = String(obj?.text || '').split('\n').length;
    const renderedLines = Array.isArray(obj?.textLines)
      ? obj.textLines.length
      : (Array.isArray(obj?._textLines) ? obj._textLines.length : sourceLines);
    return renderedLines > sourceLines ? 'fixed' : 'auto';
  }

  function naturalTextContentWidth(obj) {
    const Fabric = f();
    const TextClass = Fabric?.Textbox || Fabric?.Text || Fabric?.IText;
    if (!obj || !TextClass) return Math.max(40, Number(obj?.width) || 40);
    const metricProperties = [
      'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontVariant',
      'charSpacing', 'stroke', 'strokeWidth', 'paintFirst', 'direction'
    ];
    const properties = metricProperties.reduce((result, key) => {
      if (obj[key] !== undefined) result[key] = obj[key];
      return result;
    }, {});
    const text = String(obj.text || '');
    if (!text) return 40;
    const probe = new TextClass(text, {
      ...properties,
      width: 1000000,
      splitByGrapheme: obj.splitByGrapheme,
      styles: clone(obj.styles || {})
    });
    // Textbox wraps words differently from Text (word-boundary kerning, tabs
    // and per-character styles). Measure with the same layout engine, then
    // verify the fitted result rather than trusting a raw canvas string width.
    const sourceLines = text.split(/\r?\n/).length;
    const width = Math.max(0, ...probe._textLines.map((_, i) => probe.getLineWidth(i)));
    let nextWidth = Math.max(40, Math.ceil(width + 0.01));
    for (let attempt = 0; attempt < 12; attempt++) {
      probe.set({ width: nextWidth, dynamicMinWidth: 0 });
      probe.initDimensions?.();
      if (probe.textLines.length <= sourceLines) return Math.max(nextWidth, Math.ceil(probe.width));
      nextWidth = Math.max(nextWidth + 1, Math.ceil(probe.width + 0.01));
    }
    return nextWidth;
  }

  function fitAutoTextWidth(obj, canvas) {
    if (!isTextObject(obj) || inferTextWidthMode(obj) !== 'auto') return false;
    obj.asmTextWidthMode = 'auto';
    const nextWidth = naturalTextContentWidth(obj);
    if (Math.abs((Number(obj.width) || 0) - nextWidth) < 0.5) return false;
    const topLeft = obj.getPointByOrigin('left', 'top');
    obj.set({ width: nextWidth, dynamicMinWidth: 0 });
    obj.initDimensions?.();
    obj.set({ width: nextWidth });
    obj.setPositionByOrigin(topLeft, 'left', 'top');
    obj.dirty = true;
    obj.setCoords?.();
    canvas?.requestRenderAll?.();
    return true;
  }

  // -----------------------------------------------------------------------------
  // 網路字型載完後重排文字
  // Fabric 依 fontFamily 快取每個字的寬度；畫布若在 Noto 等網路字型載完前就建立，
  // 會一直用備用字型（例如 PMingLiU）的寬度。自動寬度的文字框是照當時字型剛好包住，
  // 字寬差一點最後一個字就會被擠到下一行。字型載完時清快取重排，並把被擠出多一行的
  // 自動寬度文字框放寬到裝得下。
  // -----------------------------------------------------------------------------
  let fontRelayoutTimer = null;
  function walkTextObjects(objects, visit) {
    for (const obj of objects || []) {
      if (isTextObject(obj)) visit(obj);
      if (typeof obj?.getObjects === 'function') walkTextObjects(obj.getObjects(), visit);
    }
  }
  function relayoutTextForFonts() {
    const Fabric = f();
    if (!Fabric || !fabricCanvases.size) return;
    Fabric.util?.clearFabricFontCache?.();
    const changedSlides = [];
    for (const [slideId, canvas] of fabricCanvases) {
      let widened = false;
      walkTextObjects(canvas.getObjects(), obj => {
        obj.initDimensions?.();
        const sourceLines = String(obj.text || '').split(/\r?\n/).length;
        if (obj.asmTextWidthMode === 'auto' && (obj._textLines?.length || 0) > sourceLines && !obj.isEditing) {
          widened = fitAutoTextWidth(obj, canvas) || widened;
        }
        obj.dirty = true;
        obj.setCoords?.();
      });
      canvas.requestRenderAll();
      if (widened) changedSlides.push(slideId);
    }
    if (!changedSlides.length) return;
    for (const slideId of changedSlides) {
      const slide = getSlideById(slideId);
      const canvas = fabricCanvases.get(slideId);
      if (slide && canvas) slide.canvas = serializeFabricCanvas(canvas);
    }
    saveDeck({ history: false });
  }
  function scheduleTextRelayoutForFonts() {
    clearTimeout(fontRelayoutTimer);
    fontRelayoutTimer = setTimeout(relayoutTextForFonts, 120);
  }
  document.fonts?.addEventListener?.('loadingdone', scheduleTextRelayoutForFonts);

  function normalizeTextBoxResize(obj, canvas, widthOnly = false) {
    if (!isTextObject(obj)) return;
    const scaleX = Number.isFinite(obj.scaleX) ? obj.scaleX : 1;
    const nextWidth = Math.max(40, (obj.width || 40) * (widthOnly ? 1 : scaleX));
    if (widthOnly) {
      obj.asmTextWidthMode = 'fixed';
      if (Math.abs(nextWidth - obj.width) < 0.001) return;
    }
    if (!widthOnly && Math.abs(scaleX - 1) < 0.001 && Math.abs((obj.scaleY || 1) - 1) < 0.001
      && Math.abs(nextWidth - obj.width) < 0.001) return;
    obj.set({
      width: nextWidth,
      scaleX: widthOnly ? obj.scaleX : 1,
      scaleY: widthOnly ? obj.scaleY : 1,
      asmTextWidthMode: 'fixed'
    });
    if (obj.initDimensions) obj.initDimensions();
    obj.dirty = true;
    obj.setCoords();
    if (canvas) {
      if (canvas.clearContext && canvas.contextTop) canvas.clearContext(canvas.contextTop);
      canvas.requestRenderAll();
    }
  }

  // -----------------------------------------------------------------------------
  // 新增元件與媒體
  // 工具列動作建立具預設樣式的 Fabric 或 widget 物件，完成後統一選取、存檔並刷新編輯面板。
  // -----------------------------------------------------------------------------
  function addObject(kind, point, text = 'New text', richText = null) {
    if (kind === 'video') {
      openVideoInsertDialog();
      return;
    }
    if (kind === 'latex' || kind === 'code' || kind === 'table') {
      addWidget(kind, point);
      return;
    }
    if (kind === 'structure' || String(kind).startsWith('structure:')) {
      const mode = String(kind).includes(':') ? String(kind).split(':')[1] : 'normal';
      addWidget('structure', point, mode);
      return;
    }

    const canvas = currentFabricCanvas();
    document.body.dataset.lastTool = kind;
    if (!canvas) {
      document.body.dataset.lastToolStatus = 'missing-canvas';
      return;
    }
    const left = Math.max(24, Math.min(point.x - 100, SLIDE_W - 240));
    const top = Math.max(24, Math.min(point.y - 50, SLIDE_H - 160));
    let obj = null;

    try {
      if (kind === 'text') {
        const Fabric = f();
        const TextClass = Fabric.Textbox || Fabric.IText || Fabric.Text;
        obj = new TextClass(text, {
          left,
          top,
          width: 360,
          fontSize: 18,
          fontFamily: DEFAULT_FONT_FAMILY,
          fontWeight: 'bold',
          fill: '#1f282d',
          styles: {},
          asmInlineScripts: true,
          asmInlineScriptBaseStyles: {},
          asmGraphemeVersion: 2,
          asmTextWidthMode: 'auto'
        });
      } else {
        obj = createShape(kind, left, top);
      }
    } catch (err) {
      document.body.dataset.lastToolStatus = `failed:${err.message}`;
      console.error('Failed to add Fabric object', err);
      return;
    }

    if (!obj) {
      document.body.dataset.lastToolStatus = 'no-object';
      return;
    }

    try {
      if (kind === 'text' && richText) {
        obj.set(richText.base);
        // Fabric accepts one declaration per call for selection styles.
        (richText.authoredStyles || richText.styles).forEach((style, index) => obj.setSelectionStyles(style, index, index + 1));
        obj.asmInlineScriptBaseStyles = window.ASMInlineScripts.copyStyles(obj.styles);
      }
      configureObject(obj);
      if (kind === 'text') fitAutoTextWidth(obj, canvas);
      const slide = getSlide();
      obj.set({ layerIndex: nextUnifiedLayerIndex(slide, canvas) });
      canvas.add(obj);
      canvas.setActiveObject(obj);
      canvas.requestRenderAll();
      syncCurrentSlideCanvas();
      syncUnifiedLayerStyles(slide, canvas);
      updateObjectToolbar(obj, canvas);
      pendingTool = null;
      updateArmedTool();
      document.body.dataset.lastToolStatus = `added:${kind}`;
    } catch (err) {
      document.body.dataset.lastToolStatus = `failed-add:${err.message}`;
      console.error('Failed to attach Fabric object', err);
    }
  }

  function defaultCode() {
    return [
      '#include <bits/stdc++.h>',
      'using namespace std;',
      '',
      'int main() {',
      '    cout << "AlgoShowMaker";',
      '    return 0;',
      '}'
    ].join('\n');
  }

  function addWidget(type, point, structureMode = 'normal') {
    const slide = getSlide();
    if (!slide) return;
    slide.widgets = normalizeWidgets(slide.widgets);
    const normalizedStructureMode = type === 'table'
      ? 'table'
      : (STRUCTURE_MODES.includes(structureMode) ? structureMode : 'normal');
    const isStructure = type === 'structure';
    const isTable = type === 'table';
    const isCellGrid = isStructure || isTable;
    const structureWidth = normalizedStructureMode === 'stack' ? 360 : 640;
    const structureHeight = normalizedStructureMode === 'normal' || normalizedStructureMode === 'queue' || normalizedStructureMode === 'disk'
      ? 240
      : 330;
    const widgetWidth = type === 'code' ? 560 : (isCellGrid ? structureWidth : 360);
    const widgetHeight = type === 'code' ? 230 : (isCellGrid ? structureHeight : 104);
    const widget = {
      id: randomId(),
      type,
      x: Math.max(24, Math.min(point.x - widgetWidth / 2, SLIDE_W - widgetWidth - 24)),
      y: Math.max(24, Math.min(point.y - widgetHeight / 2, SLIDE_H - widgetHeight - 24)),
      w: widgetWidth,
      h: widgetHeight,
      language: 'cpp',
      fontSize: type === 'code' ? 21 : (isCellGrid ? 18 : 34),
      focusLines: '',
      showLineNumbers: false,
      scale: 1,
      layerIndex: nextUnifiedLayerIndex(slide, currentFabricCanvas()),
      ...normalizeAnimationSettings(),
      content: type === 'code'
        ? defaultCode()
        : (isCellGrid
          ? (isTable
            ? '欄位 1 | 欄位 2 | 欄位 3\n資料 1 | 資料 2 | 資料 3\n資料 4 | 資料 5 | 資料 6'
            : (normalizedStructureMode === 'matrix' ? '0, 0, 0\n0, 0, 0' : '0, 0, 0, 0, 0, 0, 0'))
          : String.raw`\(\sum_{i=1}^{n} i = \frac{n(n+1)}{2}\)`)
    };
    if (isCellGrid) {
      Object.assign(widget, {
        structureMode: normalizedStructureMode,
        indexMode: 0,
        indexBase: 0,
        itemsPerRow: 0,
        gap: 0,
        cellSize: 58,
        manualSize: true,
        baseFill: '#f8fbfa',
        borderColor: '#344247',
        textColor: '#1f282d',
        lineColor: '#66767b',
        highlightColor: structureStyleDefaults(normalizedStructureMode).highlight,
        focusColor: structureStyleDefaults(normalizedStructureMode).focus,
        pointColor: structureStyleDefaults(normalizedStructureMode).point,
        markColor: structureStyleDefaults(normalizedStructureMode).mark,
        backgroundColor: structureStyleDefaults(normalizedStructureMode).background,
        frameBackgroundEnabled: true,
        frameBackgroundColor: DEFAULT_STRUCTURE_FRAME_BACKGROUND,
        treeLayout: 'compact',
        treeHorizontal: false,
        treeArrowColor: '#333333',
        treeRendererVersion: 3,
        structureFrameVersion: 4,
        annotationIndices: '',
        annotationColor: '#000000',
        annotationText: '',
        annotationLabels: {},
        cellStyles: {},
        highlightIndices: '',
        focusIndices: '',
        pointIndices: '',
        markIndices: '',
        backgroundIndices: ''
      });
      if (isStructure) widget.structureName = defaultStructureName(normalizedStructureMode);
      if (isTable) {
        Object.assign(widget, {
          tableData: [
            ['欄位 1', '欄位 2', '欄位 3'],
            ['資料 1', '資料 2', '資料 3'],
            ['資料 4', '資料 5', '資料 6']
          ],
          tableHeaderRow: true,
          tableHeaderColumn: false,
          tableHeaderFill: '#d9efeb',
          tableBodyFill: '#ffffff',
          tableBorderColor: '#344247',
          tableTextColor: '#1f282d',
          frameBackgroundEnabled: false
        });
        stripTableStructureStyles(widget);
      }
      if (isStructure && normalizedStructureMode === 'binary_tree') widget.treeData = legacyTreeData(widget.content);
      if (isStructure && normalizedStructureMode === 'segment_tree') {
        widget.segmentDomainLength = 7;
        widget.content = normalizeSegmentValues(linearStructureValues(widget.content), 7).join(', ');
      }
      const naturalSize = constrainedStructureSize(widget);
      widget.w = naturalSize.width;
      widget.h = naturalSize.height;
      widget.x = Math.max(24, Math.min(point.x - widget.w / 2, SLIDE_W - widget.w - 24));
      widget.y = Math.max(24, Math.min(point.y - widget.h / 2, SLIDE_H - widget.h - 24));
    }
    slide.widgets.push(widget);
    saveDeck();
    pendingTool = null;
    updateArmedTool();
    document.body.dataset.lastToolStatus = `added:${type}`;
    appendWidgetsToCurrentSlide([widget]);
    syncUnifiedLayerStyles(slide, currentFabricCanvas());
    const el = document.querySelector(`.slide-widget[data-widget-id="${widget.id}"]`);
    if (el) refreshWidgetElement(el, widget);
    selectWidget(widget.id);
  }

  function createShape(shape, left, top) {
    const Fabric = f();
    if (shape === 'line') {
      return new Fabric.Line([-105, 0, 105, 0], {
        left: left + 105,
        top: top + 24,
        originX: 'center',
        originY: 'center',
        fill: null,
        stroke: '#344247',
        strokeWidth: 1,
        strokeLineCap: 'round',
        asmShapeType: 'line',
        strokeDashArray: shapeDashArray(shapePreferences.lineStyle)
      });
    }
    if (shape === 'arrow') {
      return new Fabric.Line([-105, 0, 105, 0], {
        left: left + 105,
        top: top + 24,
        originX: 'center',
        originY: 'center',
        fill: null,
        stroke: '#344247',
        strokeWidth: 1,
        strokeLineCap: 'round',
        strokeLineJoin: 'round',
        asmShapeType: 'arrow',
        arrowHeadSize: 24,
        arrowHeadStyle: shapePreferences.arrowHeadStyle,
        strokeDashArray: shapeDashArray(shapePreferences.lineStyle)
      });
    }
    const fill = shape === 'triangle' ? '#fff2d8' : (shape === 'rect' ? '#dff4ef' : '#eee7fb');
    const stroke = shape === 'triangle' ? '#b87927' : (shape === 'rect' ? '#1d8f83' : '#875bc7');
    if (shape === 'triangle') {
      return new Fabric.Triangle({
        left,
        top,
        width: 190,
        height: 170,
        fill,
        stroke,
        strokeWidth: 1
      });
    }
    if (shape === 'rect') {
      return new Fabric.Rect({
        left,
        top,
        width: 210,
        height: 150,
        fill,
        stroke,
        strokeWidth: 1,
        rx: 0,
        ry: 0,
        cornerRadius: 0
      });
    }
    return new Fabric.Circle({
      left,
      top,
      radius: 82,
      fill,
      stroke,
      strokeWidth: 1
    });
  }

  // 貼上的圖片先整理過再放進投影片：存檔、復原紀錄、雲端同步都是整份投影片一起處理，
  // 原始照片動輒好幾 MB 會拖慢每一次修改。
  // - 尺寸：長邊最多 2560（投影片 1280×720 的兩倍），放大檢視或高解析螢幕也清楚。
  // - 格式：無損 WebP（逐像素不變，截圖、圖表、程式碼通常比 PNG 小一半以上）跟
  //   有損 WebP 0.92（照片看不出差別）都試，無損沒有大到有損的 1.5 倍就用無損，
  //   字不會糊；照片才用有損。兩者都保留透明。瀏覽器不能輸出 WebP 時退回 PNG／JPEG。
  // - 尺寸不用縮時，只有能省下兩成以上才換掉原檔，不然維持原樣。
  // SVG（向量）跟 GIF（可能是動圖）不處理。回傳 null 代表用原檔。
  const INSERTED_IMAGE_MAX_SIDE = 2560;
  const INSERTED_IMAGE_LOSSY_QUALITY = 0.92;

  function compactImageDataUrl(img, src, { maxSide = INSERTED_IMAGE_MAX_SIDE } = {}) {
    if (/^data:image\/(svg|gif)/i.test(src)) return null;
    const width = img.naturalWidth, height = img.naturalHeight;
    if (!width || !height) return null;
    const ratio = Math.min(1, maxSide / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * ratio));
    canvas.height = Math.max(1, Math.round(height * ratio));
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    try {
      let lossless = canvas.toDataURL('image/webp', 1);
      let lossy;
      if (lossless.startsWith('data:image/webp')) {
        lossy = canvas.toDataURL('image/webp', INSERTED_IMAGE_LOSSY_QUALITY);
      } else {
        lossless = canvas.toDataURL('image/png');
        const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let opaque = true;
        for (let i = 3; i < pixels.length && opaque; i += 4) opaque = pixels[i] === 255;
        lossy = opaque ? canvas.toDataURL('image/jpeg', INSERTED_IMAGE_LOSSY_QUALITY) : lossless;
      }
      const best = lossless.length <= lossy.length * 1.5 ? lossless : lossy;
      if (ratio < 1) return best;
      return best.length < src.length * 0.8 ? best : null;
    } catch {
      return null;
    }
  }

  function insertImageFromDataUrl(src, left, top, destination = null, { compacted = false } = {}) {
    const canvas = destination?.canvas || currentFabricCanvas();
    const slide = destination?.slide || getSlide();
    const Fabric = f();
    const ImageClass = Fabric.FabricImage || Fabric.Image;
    if (!canvas || !slide || !ImageClass) return;

    const img = new Image();
    img.onload = () => {
      const smaller = compacted ? null : compactImageDataUrl(img, src);
      if (smaller) {
        insertImageFromDataUrl(smaller, left, top, destination, { compacted: true });
        return;
      }
      const obj = new ImageClass(img, { left, top });
      obj.scaleToWidth(320);
      configureObject(obj);
      obj.set({ layerIndex: nextUnifiedLayerIndex(slide, canvas) });
      canvas.add(obj);
      if (canvas === currentFabricCanvas()) canvas.setActiveObject(obj);
      canvas.requestRenderAll();
      slide.canvas = serializeFabricCanvas(canvas);
      saveDeck();
      syncUnifiedLayerStyles(slide, canvas);
      if (canvas === currentFabricCanvas()) updateObjectToolbar(obj, canvas);
    };
    img.onerror = () => setCloudStatus('error', '圖片貼上失敗：格式無法解碼或來源不允許讀取，請重新複製圖片後再試');
    img.src = src;
  }

  // -----------------------------------------------------------------------------
  // 舊投影片的大圖
  // 之前貼上的圖片是原檔 PNG／JPEG，整份投影片每次存檔都要帶著它們，編輯會卡。
  // 開啟或匯入後在背景重新編碼一次（尺寸不變，物件位置與縮放都不動），
  // 規則同貼上：無損 WebP 不超過有損 1.5 倍就用無損，且要小 20% 以上才換。
  // -----------------------------------------------------------------------------
  const IMAGE_COMPACT_SKIP_KEY = 'asm-image-compact-skip';
  const IMAGE_COMPACT_MIN_CHARS = 136000;  // 約 100KB 以下的圖不值得處理
  let deckImageCompaction = null;

  function imageCompactKey(src) {
    return `${src.length}:${src.slice(-48)}`;
  }
  function walkSavedImages(objects, visit) {
    for (const obj of objects || []) {
      if (String(obj?.type || '').toLowerCase() === 'image' && typeof obj.src === 'string') visit(obj);
      if (Array.isArray(obj?.objects)) walkSavedImages(obj.objects, visit);
    }
  }
  function walkLiveImages(objects, visit) {
    for (const obj of objects || []) {
      if (String(obj?.type || '').toLowerCase() === 'image' && typeof obj.getSrc === 'function') visit(obj);
      if (typeof obj?.getObjects === 'function') walkLiveImages(obj.getObjects(), visit);
    }
  }
  function forEachSavedImage(visit) {
    for (const { slide } of orderedDeckSlides()) {
      if (slide.canvas && typeof slide.canvas === 'object') walkSavedImages(slide.canvas.objects, visit);
    }
  }
  function loadImageElement(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('image decode failed'));
      img.src = src;
    });
  }

  function compactDeckImages() {
    if (deckImageCompaction || sharedAccess === 'view') return deckImageCompaction;
    deckImageCompaction = (async () => {
      let skip;
      try { skip = new Set(JSON.parse(localStorage.getItem(IMAGE_COMPACT_SKIP_KEY) || '[]')); } catch { skip = new Set(); }
      const sources = new Set();
      forEachSavedImage(obj => {
        if (obj.src.length > IMAGE_COMPACT_MIN_CHARS && /^data:image\/(png|jpe?g|bmp)/i.test(obj.src)
          && !skip.has(imageCompactKey(obj.src))) sources.add(obj.src);
      });
      if (!sources.size) return 0;
      const replaced = new Map();
      for (const src of sources) {
        try {
          const smaller = compactImageDataUrl(await loadImageElement(src), src, { maxSide: Infinity });
          if (smaller) replaced.set(src, { src: smaller, element: await loadImageElement(smaller) });
          else skip.add(imageCompactKey(src));
        } catch {
          skip.add(imageCompactKey(src));
        }
        await new Promise(resolve => setTimeout(resolve, 0));  // 每張之間讓出主執行緒
      }
      // 壓不小的圖記下來，下次開啟不用再試
      try { localStorage.setItem(IMAGE_COMPACT_SKIP_KEY, JSON.stringify([...skip].slice(-200))); } catch {}
      if (!replaced.size) return 0;
      // 處理期間投影片可能有改動，以目前的投影片為準再換一次
      forEachSavedImage(obj => { const next = replaced.get(obj.src); if (next) obj.src = next.src; });
      for (const canvas of fabricCanvases.values()) {
        let changed = false;
        walkLiveImages(canvas.getObjects(), obj => {
          const next = replaced.get(obj.getSrc());
          if (!next) return;
          obj.setElement(next.element, { width: obj.width, height: obj.height });
          obj.dirty = true;
          changed = true;
        });
        if (changed) canvas.requestRenderAll();
      }
      // 復原紀錄裡的舊快照也換掉，否則按復原會把大圖帶回來
      history = history.map(snapshot => {
        let next = snapshot;
        for (const [from, to] of replaced) if (next.includes(from)) next = next.split(from).join(to.src);
        return next;
      });
      saveDeck({ history: false });
      document.body.dataset.deckImagesCompacted = String(replaced.size);
      return replaced.size;
    })().catch(error => {
      console.warn('壓縮舊圖片失敗，維持原圖', error);
      return 0;
    }).finally(() => { deckImageCompaction = null; });
    return deckImageCompaction;
  }

  function syncCurrentSlideCanvas({ history = true } = {}) {
    const canvas = currentFabricCanvas();
    const slide = getSlide();
    if (!canvas || !slide) return;
    slide.canvas = serializeFabricCanvas(canvas);
    saveDeck({ history });
    syncSlideAutoAnimate(slide);
    syncFabricFragmentProxies(slide.id, canvas);
    syncTtsEditor();
  }

  function isEditableDomTarget(event) {
    const target = event.target;
    return !!(target && target.closest && target.closest('input, textarea, select, [contenteditable="true"]'));
  }

  function activeFabricObjects() {
    const canvas = currentFabricCanvas();
    return canvas ? canvas.getActiveObjects() : [];
  }

  function snapBypassRequested(event) {
    return !!(event?.altKey || event?.ctrlKey || event?.metaKey);
  }

  function snapBounds(source) {
    const left = Number(source.left) || 0;
    const top = Number(source.top) || 0;
    const width = Math.max(0, Number(source.width) || 0);
    const height = Math.max(0, Number(source.height) || 0);
    return {
      ...source,
      left,
      top,
      width,
      height,
      right: left + width,
      bottom: top + height,
      centerX: left + width / 2,
      centerY: top + height / 2
    };
  }

  // -----------------------------------------------------------------------------
  // 吸附、對齊與多選操作
  // 把 Fabric 與 HTML widget 轉成同一套邊界資料；拖曳只顯示暫時導線，落點後才寫回 deck。
  // -----------------------------------------------------------------------------
  function snapCandidateBounds(canvas, excludedFabric = new Set(), excludedWidgetIds = new Set()) {
    // 投影片本身也是貼齊目標：所有物件（文字、圖片、圖形、影片、程式碼…）都會貼齊四邊與中線。
    const candidates = [snapBounds({ kind: 'slide', id: 'slide', left: 0, top: 0, width: SLIDE_W, height: SLIDE_H })];
    canvas?.getObjects().forEach(object => {
      if (!object.visible || excludedFabric.has(object)) return;
      const bounds = object.getBoundingRect(true, true);
      candidates.push(snapBounds({
        kind: 'fabric',
        id: object.fragmentProxyId || object,
        left: bounds.left,
        top: bounds.top,
        width: bounds.width,
        height: bounds.height
      }));
    });
    const slide = getSlide();
    (slide?.widgets || []).forEach(widget => {
      if (excludedWidgetIds.has(widget.id)) return;
      candidates.push(snapBounds({
        kind: 'widget',
        id: widget.id,
        ...widgetSlideBounds(widget)
      }));
    });
    return candidates;
  }

  function clearSnapGuides() {
    if (!snapGuideLayer) return;
    snapGuideLayer.hidden = true;
    snapGuideLayer.replaceChildren();
  }

  function renderSnapGuides(guides, canvas = currentFabricCanvas()) {
    if (!snapGuideLayer || !guides.length || !document.body.classList.contains('asm-edit-mode')) {
      clearSnapGuides();
      return;
    }
    const rect = fabricSlideRect(canvas);
    if (!rect) {
      clearSnapGuides();
      return;
    }
    const scaleX = rect.width / SLIDE_W;
    const scaleY = rect.height / SLIDE_H;
    snapGuideLayer.style.left = `${rect.left}px`;
    snapGuideLayer.style.top = `${rect.top}px`;
    snapGuideLayer.style.width = `${rect.width}px`;
    snapGuideLayer.style.height = `${rect.height}px`;
    const nodes = guides.map(guide => {
      const line = document.createElement('div');
      const vertical = guide.orientation === 'vertical';
      line.className = `snap-guide-line ${vertical ? 'is-vertical' : 'is-horizontal'}${guide.type === 'spacing' ? ' is-spacing' : ''}`;
      if (vertical) {
        line.style.left = `${guide.position * scaleX}px`;
        line.style.top = `${guide.start * scaleY}px`;
        line.style.height = `${Math.max(1, (guide.end - guide.start) * scaleY)}px`;
      } else {
        line.style.left = `${guide.start * scaleX}px`;
        line.style.top = `${guide.position * scaleY}px`;
        line.style.width = `${Math.max(1, (guide.end - guide.start) * scaleX)}px`;
      }
      if (guide.type === 'spacing' && guide.label != null) {
        const label = document.createElement('span');
        label.className = 'snap-guide-label';
        label.textContent = String(Math.round(guide.label));
        line.appendChild(label);
      }
      return line;
    });
    snapGuideLayer.replaceChildren(...nodes);
    snapGuideLayer.hidden = false;
  }

  function calculateObjectSnap(rawMoving, candidates, { allowX = true, allowY = true } = {}) {
    const moving = snapBounds(rawMoving);
    let bestX = null;
    let bestY = null;
    const consider = (current, delta, guideFactory) => {
      const distance = Math.abs(delta);
      if (distance > SNAP_THRESHOLD || (current && distance >= current.distance)) return current;
      return { delta, distance, guideFactory };
    };

    candidates.forEach(candidate => {
      if (allowX) {
        const anchors = [
          [moving.left, candidate.left],
          [moving.centerX, candidate.centerX],
          [moving.right, candidate.right]
        ];
        anchors.forEach(([from, to]) => {
          bestX = consider(bestX, to - from, snapped => [{
            orientation: 'vertical',
            type: 'alignment',
            position: to,
            start: Math.min(snapped.top, candidate.top),
            end: Math.max(snapped.bottom, candidate.bottom)
          }]);
        });
      }
      if (allowY) {
        const anchors = [
          [moving.top, candidate.top],
          [moving.centerY, candidate.centerY],
          [moving.bottom, candidate.bottom]
        ];
        anchors.forEach(([from, to]) => {
          bestY = consider(bestY, to - from, snapped => [{
            orientation: 'horizontal',
            type: 'alignment',
            position: to,
            start: Math.min(snapped.left, candidate.left),
            end: Math.max(snapped.right, candidate.right)
          }]);
        });
      }
    });

    // 等距只比較物件之間的間隔，不把投影片外框當成一個物件。
    const objects = candidates.filter(candidate => candidate.kind !== 'slide');
    const byX = [...objects].sort((a, b) => a.left - b.left);
    if (allowX) {
      for (let index = 0; index < byX.length - 1; index += 1) {
        const first = byX[index];
        const second = byX[index + 1];
        if (first.right > second.left) continue;
        const rowTolerance = Math.max(20, Math.min(first.height, second.height, moving.height) / 2);
        const rowCenter = (first.centerY + second.centerY) / 2;
        if (Math.abs(first.centerY - second.centerY) > rowTolerance || Math.abs(moving.centerY - rowCenter) > rowTolerance) continue;
        const existingGap = second.left - first.right;
        const guideY = Math.min(SLIDE_H - 12, Math.max(first.bottom, second.bottom, moving.bottom) + 18);
        const afterLeft = second.right + existingGap;
        bestX = consider(bestX, afterLeft - moving.left, snapped => [
          { orientation: 'horizontal', type: 'spacing', position: guideY, start: first.right, end: second.left, label: existingGap },
          { orientation: 'horizontal', type: 'spacing', position: guideY, start: second.right, end: snapped.left, label: existingGap }
        ]);
        const beforeLeft = first.left - existingGap - moving.width;
        bestX = consider(bestX, beforeLeft - moving.left, snapped => [
          { orientation: 'horizontal', type: 'spacing', position: guideY, start: snapped.right, end: first.left, label: existingGap },
          { orientation: 'horizontal', type: 'spacing', position: guideY, start: first.right, end: second.left, label: existingGap }
        ]);
        const available = second.left - first.right - moving.width;
        if (available >= 0) {
          const equalGap = available / 2;
          const betweenLeft = first.right + equalGap;
          bestX = consider(bestX, betweenLeft - moving.left, snapped => [
            { orientation: 'horizontal', type: 'spacing', position: guideY, start: first.right, end: snapped.left, label: equalGap },
            { orientation: 'horizontal', type: 'spacing', position: guideY, start: snapped.right, end: second.left, label: equalGap }
          ]);
        }
      }
    }

    const byY = [...objects].sort((a, b) => a.top - b.top);
    if (allowY) {
      for (let index = 0; index < byY.length - 1; index += 1) {
        const first = byY[index];
        const second = byY[index + 1];
        if (first.bottom > second.top) continue;
        const columnTolerance = Math.max(20, Math.min(first.width, second.width, moving.width) / 2);
        const columnCenter = (first.centerX + second.centerX) / 2;
        if (Math.abs(first.centerX - second.centerX) > columnTolerance || Math.abs(moving.centerX - columnCenter) > columnTolerance) continue;
        const existingGap = second.top - first.bottom;
        const guideX = Math.min(SLIDE_W - 12, Math.max(first.right, second.right, moving.right) + 18);
        const afterTop = second.bottom + existingGap;
        bestY = consider(bestY, afterTop - moving.top, snapped => [
          { orientation: 'vertical', type: 'spacing', position: guideX, start: first.bottom, end: second.top, label: existingGap },
          { orientation: 'vertical', type: 'spacing', position: guideX, start: second.bottom, end: snapped.top, label: existingGap }
        ]);
        const beforeTop = first.top - existingGap - moving.height;
        bestY = consider(bestY, beforeTop - moving.top, snapped => [
          { orientation: 'vertical', type: 'spacing', position: guideX, start: snapped.bottom, end: first.top, label: existingGap },
          { orientation: 'vertical', type: 'spacing', position: guideX, start: first.bottom, end: second.top, label: existingGap }
        ]);
        const available = second.top - first.bottom - moving.height;
        if (available >= 0) {
          const equalGap = available / 2;
          const betweenTop = first.bottom + equalGap;
          bestY = consider(bestY, betweenTop - moving.top, snapped => [
            { orientation: 'vertical', type: 'spacing', position: guideX, start: first.bottom, end: snapped.top, label: equalGap },
            { orientation: 'vertical', type: 'spacing', position: guideX, start: snapped.bottom, end: second.top, label: equalGap }
          ]);
        }
      }
    }

    const dx = bestX?.delta || 0;
    const dy = bestY?.delta || 0;
    const snapped = snapBounds({ ...moving, left: moving.left + dx, top: moving.top + dy });
    return {
      dx,
      dy,
      guides: [
        ...(bestX?.guideFactory(snapped) || []),
        ...(bestY?.guideFactory(snapped) || [])
      ]
    };
  }

  function resizeEdgeFlags(edge) {
    const value = String(edge || '').toLowerCase();
    return {
      left: value.includes('left') || ['ml', 'tl', 'bl'].includes(value),
      right: value.includes('right') || ['mr', 'tr', 'br'].includes(value),
      top: value.includes('top') || ['mt', 'tl', 'tr'].includes(value),
      bottom: value.includes('bottom') || ['mb', 'bl', 'br'].includes(value)
    };
  }

  function calculateResizeSnap(rawMoving, candidates, edge) {
    const moving = snapBounds(rawMoving);
    const flags = resizeEdgeFlags(edge);
    const xEdge = flags.left ? 'left' : (flags.right ? 'right' : null);
    const yEdge = flags.top ? 'top' : (flags.bottom ? 'bottom' : null);
    let bestX = null;
    let bestY = null;
    const consider = (current, delta, candidate, position) => {
      const distance = Math.abs(delta);
      if (distance > SNAP_THRESHOLD || (current && distance >= current.distance)) return current;
      return { delta, distance, candidate, position };
    };

    candidates.forEach(candidate => {
      if (xEdge) {
        [candidate.left, candidate.centerX, candidate.right].forEach(position => {
          bestX = consider(bestX, position - moving[xEdge], candidate, position);
        });
      }
      if (yEdge) {
        [candidate.top, candidate.centerY, candidate.bottom].forEach(position => {
          bestY = consider(bestY, position - moving[yEdge], candidate, position);
        });
      }
    });

    const bounds = { ...moving };
    if (bestX) {
      if (xEdge === 'left') {
        bounds.left += bestX.delta;
        bounds.width -= bestX.delta;
      } else {
        bounds.width += bestX.delta;
      }
    }
    if (bestY) {
      if (yEdge === 'top') {
        bounds.top += bestY.delta;
        bounds.height -= bestY.delta;
      } else {
        bounds.height += bestY.delta;
      }
    }
    Object.assign(bounds, snapBounds(bounds));

    const xGuides = bestX ? [{
      orientation: 'vertical',
      type: 'alignment',
      position: bestX.position,
      start: Math.min(bounds.top, bestX.candidate.top),
      end: Math.max(bounds.bottom, bestX.candidate.bottom)
    }] : [];
    const yGuides = bestY ? [{
      orientation: 'horizontal',
      type: 'alignment',
      position: bestY.position,
      start: Math.min(bounds.left, bestY.candidate.left),
      end: Math.max(bounds.right, bestY.candidate.right)
    }] : [];
    return {
      bounds,
      distanceX: bestX?.distance ?? Infinity,
      distanceY: bestY?.distance ?? Infinity,
      xGuides,
      yGuides,
      guides: [...xGuides, ...yGuides]
    };
  }

  function applyFabricObjectSnap(event, canvas) {
    const target = event?.target;
    if (!target || snapBypassRequested(event?.e)) {
      clearSnapGuides();
      return;
    }
    const activeObjects = new Set(canvas.getActiveObjects());
    const bounds = target.getBoundingRect(true, true);
    const candidates = snapCandidateBounds(canvas, activeObjects, new Set());
    const axis = target.__asmShiftLockAxis;
    const result = calculateObjectSnap(bounds, candidates, {
      allowX: axis !== 'vertical',
      allowY: axis !== 'horizontal'
    });
    if (result.dx || result.dy) {
      target.set({
        left: (target.left || 0) + result.dx,
        top: (target.top || 0) + result.dy
      });
      target.setCoords();
    }
    renderSnapGuides(result.guides, canvas);
  }

  // candidates／guideCanvas 供選取框（另一張 Fabric 畫布）共用：貼齊目標與導線都以投影片主畫布為準。
  function applyFabricResizeSnap(event, canvas, { candidates: givenCandidates = null, guideCanvas = canvas } = {}) {
    const target = event?.target;
    const corner = event?.transform?.corner;
    if (!target || !corner || snapBypassRequested(event?.e)) {
      if (event?.transform) delete event.transform.__asmUniformResizeSnap;
      clearSnapGuides();
      return;
    }
    const flags = resizeEdgeFlags(corner);
    const uniform = !isTextObject(target) && (flags.left || flags.right) && (flags.top || flags.bottom)
      && event.transform.action === 'scale'
      && Boolean(canvas.uniformScaling) !== Boolean(event.e?.[canvas.uniScaleKey]);
    const locked = event.transform.__asmUniformResizeSnap;
    if (uniform && locked && Number.isFinite(event.e?.[locked.pointerKey])
      && Math.abs(event.e[locked.pointerKey] - locked.pointer) <= locked.threshold) {
      // While the pointer travels along the guide, hold the entire geometry,
      // not just one dimension. Fabric has already applied this move's raw scale.
      target.set(locked.geometry);
      target.setCoords();
      target.dirty = true;
      canvas.requestRenderAll();
      renderSnapGuides(locked.guides, guideCanvas);
      return;
    }
    delete event.transform.__asmUniformResizeSnap;
    const resizeEdge = isTextObject(target)
      ? (flags.left ? 'left' : (flags.right ? 'right' : ''))
      : corner;
    if (!resizeEdge) {
      clearSnapGuides();
      return;
    }
    const activeObjects = new Set(canvas.getActiveObjects());
    const current = snapBounds(target.getBoundingRect(true, true));
    const candidates = givenCandidates || snapCandidateBounds(canvas, activeObjects, new Set());
    const result = calculateResizeSnap(current, candidates, resizeEdge);
    if (!Number.isFinite(result.distanceX) && !Number.isFinite(result.distanceY)) {
      clearSnapGuides();
      return;
    }

    const next = result.bounds;
    const nextFlags = resizeEdgeFlags(resizeEdge);
    const anchorX = nextFlags.left ? current.right : (nextFlags.right ? current.left : current.centerX);
    const anchorY = nextFlags.top ? current.bottom : (nextFlags.bottom ? current.top : current.centerY);
    const useX = Number.isFinite(result.distanceX) && result.distanceX <= result.distanceY;
    if (uniform && current.width > 0 && current.height > 0) {
      const ratio = Math.max(0.01, useX ? next.width / current.width : next.height / current.height);
      target.set({ scaleX: target.scaleX * ratio, scaleY: target.scaleY * ratio });
    } else if (Number.isFinite(result.distanceX) && current.width > 0) {
      const ratioX = Math.max(0.01, next.width / current.width);
      if (isTextObject(target)) target.set({ width: Math.max(40, (Number(target.width) || 40) * ratioX) });
      else target.set({ scaleX: (Number(target.scaleX) || 1) * ratioX });
    }
    if (!uniform && Number.isFinite(result.distanceY) && current.height > 0 && !isTextObject(target)) {
      const ratioY = Math.max(0.01, next.height / current.height);
      target.set({ scaleY: (Number(target.scaleY) || 1) * ratioY });
    }
    target.setCoords();
    const updated = snapBounds(target.getBoundingRect(true, true));
    const updatedAnchorX = nextFlags.left ? updated.right : (nextFlags.right ? updated.left : updated.centerX);
    const updatedAnchorY = nextFlags.top ? updated.bottom : (nextFlags.bottom ? updated.top : updated.centerY);
    target.set({
      left: (Number(target.left) || 0) + anchorX - updatedAnchorX,
      top: (Number(target.top) || 0) + anchorY - updatedAnchorY
    });
    target.setCoords();
    target.dirty = true;
    canvas.requestRenderAll();
    const guides = uniform ? (useX ? result.xGuides : result.yGuides) : result.guides;
    if (uniform) {
      const pointerKey = useX ? 'clientX' : 'clientY';
      const rect = fabricSlideRect(guideCanvas);
      event.transform.__asmUniformResizeSnap = {
        pointerKey, pointer: event.e?.[pointerKey],
        threshold: SNAP_THRESHOLD * (rect ? (useX ? rect.width / SLIDE_W : rect.height / SLIDE_H) : 1),
        geometry: { left: target.left, top: target.top, scaleX: target.scaleX, scaleY: target.scaleY },
        guides
      };
    }
    renderSnapGuides(guides, guideCanvas);
  }

  function applyWidgetResizeSnap(widget, drag) {
    const current = snapBounds({
      left: widget.x,
      top: widget.y,
      width: widget.w,
      height: widget.h
    });
    const candidates = snapCandidateBounds(currentFabricCanvas(), new Set(), new Set([widget.id]));
    const result = calculateResizeSnap(current, candidates, drag.edge);
    if (!Number.isFinite(result.distanceX) && !Number.isFinite(result.distanceY)) {
      clearSnapGuides();
      return;
    }

    if (!isCellGridWidget(widget)) {
      if (Number.isFinite(result.distanceX)) {
        widget.x = result.bounds.left;
        widget.w = Math.max(40, result.bounds.width);
      }
      if (Number.isFinite(result.distanceY)) {
        widget.y = result.bounds.top;
        widget.h = Math.max(40, result.bounds.height);
      }
      renderSnapGuides(result.guides);
      return;
    }

    const flags = resizeEdgeFlags(drag.edge);
    const ratio = Math.max(0.1, drag.originalW / Math.max(1, drag.originalH));
    const useX = Number.isFinite(result.distanceX) && result.distanceX <= result.distanceY;
    const nextW = useX ? Math.max(40, result.bounds.width) : Math.max(40, result.bounds.height * ratio);
    const nextH = useX ? Math.max(40, nextW / ratio) : Math.max(40, result.bounds.height);
    widget.w = nextW;
    widget.h = nextH;
    widget.x = Math.max(0, Math.min(
      flags.left ? current.right - nextW : (flags.right ? current.left : current.centerX - nextW / 2),
      SLIDE_W - nextW
    ));
    widget.y = Math.max(0, Math.min(
      flags.top ? current.bottom - nextH : (flags.bottom ? current.top : current.centerY - nextH / 2),
      SLIDE_H - nextH
    ));
    renderSnapGuides(useX ? result.xGuides : result.yGuides);
  }

  // Fabric ActiveSelection stores children in group-local coordinates. Widget
  // positions are slide coordinates, so transform child corners before unioning.
  function fabricSlideBounds(object) {
    let corners = object.getCoords(true, true);
    if (object.group) {
      const matrix = object.group.calcTransformMatrix();
      corners = corners.map(point => f().util.transformPoint(point, matrix));
    }
    return f().util.makeBoundingBoxFromPoints(corners);
  }

  function widgetSlideBounds(widget) {
    return window.AlgoStructureRenderer.getWidgetGeometry(widget).slideBounds;
  }

  function selectedAlignmentItems() {
    const items = [];
    const canvas = currentFabricCanvas();
    activeFabricObjects().forEach(object => {
      const bounds = fabricSlideBounds(object);
      items.push({
        kind: 'fabric',
        object,
        left: bounds.left,
        top: bounds.top,
        width: bounds.width,
        height: bounds.height
      });
    });
    const slide = getSlide();
    const widgetIds = selectedWidgetIdsInCurrentSlide();
    if (slide) slide.widgets = normalizeWidgets(slide.widgets);
    (slide?.widgets || []).forEach(widget => {
      if (!widgetIds.includes(widget.id)) return;
      items.push({
        kind: 'widget',
        widget,
        ...widgetSlideBounds(widget)
      });
    });
    return { canvas, items };
  }

  function updateGroupSelectionOverlay() {
    const {canvas,items} = selectedAlignmentItems();
    const hasWidgets = items.some(item=>item.kind==='widget');
    if (canvas) canvas.__asmMixedSelection = hasWidgets;
    document.body.classList.toggle('asm-group-selection-active',hasWidgets);
    syncNativeSelectionControls(canvas,items);
  }

  function updateAlignmentToolbar() {
    updateGroupSelectionOverlay();
    if (!alignmentToolbar) return;
    const count = selectedAlignmentItems().items.length;
    alignmentToolbar.hidden = count < 2 || !document.body.classList.contains('asm-edit-mode');
    alignmentToolbar.querySelectorAll('[data-align-action^="distribute"]').forEach(button => {
      button.disabled = count < 3;
    });
  }

  function moveAlignmentItem(item, dx, dy) {
    if (!dx && !dy) return;
    if (item.kind === 'fabric') {
      item.object.set({
        left: (item.object.left || 0) + dx,
        top: (item.object.top || 0) + dy
      });
      item.object.setCoords();
      return;
    }
    item.widget.x += dx;
    item.widget.y += dy;
    const el = document.querySelector(`.slide-widget[data-widget-id="${item.widget.id}"]`);
    if (el) {
      el.style.left = `${item.widget.x}px`;
      el.style.top = `${item.widget.y}px`;
    }
  }

  function alignSelectedObjects(action) {
    const { canvas, items } = selectedAlignmentItems();
    if (items.length < 2) return;
    if (action.startsWith('distribute') && items.length < 3) return;

    if (action === 'distribute-horizontal' || action === 'distribute-vertical') {
      const horizontal = action === 'distribute-horizontal';
      const sorted = [...items].sort((a, b) => (
        horizontal
          ? (a.left + a.width / 2) - (b.left + b.width / 2)
          : (a.top + a.height / 2) - (b.top + b.height / 2)
      ));
      const start = horizontal ? sorted[0].left : sorted[0].top;
      const end = horizontal
        ? sorted[sorted.length - 1].left + sorted[sorted.length - 1].width
        : sorted[sorted.length - 1].top + sorted[sorted.length - 1].height;
      const totalSize = sorted.reduce((sum, item) => sum + (horizontal ? item.width : item.height), 0);
      const gap = (end - start - totalSize) / (sorted.length - 1);
      let cursor = start;
      sorted.forEach(item => {
        const current = horizontal ? item.left : item.top;
        moveAlignmentItem(item, horizontal ? cursor - current : 0, horizontal ? 0 : cursor - current);
        cursor += (horizontal ? item.width : item.height) + gap;
      });
    } else {
      const left = Math.min(...items.map(item => item.left));
      const top = Math.min(...items.map(item => item.top));
      const right = Math.max(...items.map(item => item.left + item.width));
      const bottom = Math.max(...items.map(item => item.top + item.height));
      items.forEach(item => {
        let dx = 0;
        let dy = 0;
        if (action === 'left') dx = left - item.left;
        if (action === 'center') dx = (left + right) / 2 - (item.left + item.width / 2);
        if (action === 'right') dx = right - (item.left + item.width);
        if (action === 'top') dy = top - item.top;
        if (action === 'middle') dy = (top + bottom) / 2 - (item.top + item.height / 2);
        if (action === 'bottom') dy = bottom - (item.top + item.height);
        moveAlignmentItem(item, dx, dy);
      });
    }

    if (canvas && activeFabricObjects().length) {
      canvas.getActiveObject()?.setCoords?.();
      canvas.requestRenderAll();
      syncCurrentSlideCanvas({ history: false });
    }
    saveDeck();
    updateAlignmentToolbar();
  }

  function selectAllCurrentObjects() {
    const canvas = currentFabricCanvas();
    if (canvas && !isTypingInFabric(canvas)) {
      const objects = canvas.getObjects();
      if (objects.length) {
        const Fabric = f();
        if (objects.length === 1) {
          canvas.setActiveObject(objects[0]);
        } else if (Fabric.ActiveSelection) {
          const selection = new Fabric.ActiveSelection(objects, { canvas });
          configureSelectionControls(selection);
          canvas.setActiveObject(selection);
        }
        canvas.requestRenderAll();
        updateObjectToolbar(canvas.getActiveObject(), canvas);
      }
    }
    selectAllCurrentWidgets();
  }

  // -----------------------------------------------------------------------------
  // 物件剪貼簿與選取生命週期
  // 剪貼簿保存可序列化副本並在貼上時重建 ID；Fabric 與 widget 共用清除、刪除及全選語意。
  // -----------------------------------------------------------------------------
  function serializeClipboardFabricObjects(canvas, objects) {
    const serialize = () => objects.map(obj => obj.toObject ? obj.toObject(FABRIC_CUSTOM_PROPS) : clone(obj));
    return withAbsoluteFabricSelection(canvas, serialize);
  }

  function copyCurrentObjects() {
    const slide = getSlide();
    const canvas = currentFabricCanvas();
    const fabricObjects = activeFabricObjects();
    const widgetIds = selectedWidgetIdsInCurrentSlide();
    objectClipboard = {
      fabric: serializeClipboardFabricObjects(canvas, fabricObjects),
      widgets: normalizeWidgets(slide?.widgets).filter(widget => widgetIds.includes(widget.id)).map(widget => clone(widget)),
      cut: false,
      token: randomId()
    };
    // Carry the serialized objects, not just a tab-local lookup token. The
    // plain-text envelope also survives clipboard bridges that strip custom MIME.
    const payload = JSON.stringify({ format: 'AlgoShowMaker.objects', version: 1,
      token: objectClipboard.token, fabric: objectClipboard.fabric, widgets: objectClipboard.widgets });
    const write = event => {
      if (!event.clipboardData) return;
      event.clipboardData.setData('application/x-algoshowmaker-objects', payload);
      event.clipboardData.setData('text/plain', `AlgoShowMaker objects:${payload}`);
      if (!objectClipboard.widgets.length && objectClipboard.fabric.length
        && objectClipboard.fabric.every(object => object.type === 'image')) {
        event.clipboardData.setData('application/x-algoshowmaker-images', JSON.stringify({ version: 1, images: objectClipboard.fabric }));
        // Other browser pages can still understand a copied single image when
        // custom clipboard formats are removed by the browser/OS bridge.
        if (objectClipboard.fabric.length === 1) {
          const image = document.createElement('img'); image.src = objectClipboard.fabric[0].src;
          event.clipboardData.setData('text/html', image.outerHTML);
        }
      }
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    document.addEventListener('copy', write, true);
    try { objectClipboard.nativeCopied = document.execCommand('copy'); }
    catch (_) { objectClipboard.nativeCopied = false; }
    finally { document.removeEventListener('copy', write, true); }
  }

  function cutCurrentObjects() {
    copyCurrentObjects();
    objectClipboard.cut = true;
    deleteCurrentObjectSelection();
  }

  async function pasteCurrentObjects(clipboard = objectClipboard) {
    const canvas = currentFabricCanvas();
    const slide = getSlide();
    if (!slide || (!clipboard.fabric.length && !clipboard.widgets.length)) return;
    // Rebase the unified selection together so interleaved Fabric/widget layers
    // retain their relative order instead of placing every widget over the text.
    const ordered = [
      ...clipboard.fabric.map((object, index) => ({ kind: 'fabric', index, layer: Number(object.layerIndex) || FABRIC_LAYER_INDEX })),
      ...clipboard.widgets.map((widget, index) => ({ kind: 'widget', index, layer: Number(widget.layerIndex) || WIDGET_LAYER_ABOVE_BASE }))
    ].sort((a, b) => a.layer - b.layer);
    const pasteLayers = { fabric: [], widget: [] };
    const baseLayer = nextUnifiedLayerIndex(slide, canvas);
    ordered.forEach((item, index) => { pasteLayers[item.kind][item.index] = baseLayer + index * STACK_LAYER_STEP; });
    let changed = false;
    if (canvas && clipboard.fabric.length) {
      const objects = await enlivenFabricObjects(clipboard.fabric);
      suppressCanvasSave = true;
      try {
        objects.forEach((obj, index) => {
          obj.set?.({ fragmentProxyId: randomId(), ttsObjectId: randomId(), layerIndex: pasteLayers.fabric[index] });
          configureObject(obj);
          obj.setCoords?.();
          canvas.add(obj);
        });
        if (objects.length === 1) {
          canvas.setActiveObject(objects[0]);
        } else if (objects.length > 1 && f().ActiveSelection) {
          const selection = new (f().ActiveSelection)(objects, { canvas });
          configureSelectionControls(selection);
          canvas.setActiveObject(selection);
        }
      } finally {
        suppressCanvasSave = false;
      }
      canvas.requestRenderAll();
      syncCurrentSlideCanvas({ history: false });
      updateObjectToolbar(canvas.getActiveObject(), canvas);
      changed = objects.length > 0;
    }
    if (clipboard.widgets.length) {
      slide.widgets = normalizeWidgets(slide.widgets);
      const pastedWidgets = clipboard.widgets.map((widget, index) => ({
        ...clone(widget), id: randomId(), layerIndex: pasteLayers.widget[index]
      }));
      slide.widgets.push(...pastedWidgets);
      selectedWidgetId = pastedWidgets.length === 1 && !clipboard.fabric.length ? pastedWidgets[0].id : null;
      appendWidgetsToCurrentSlide(pastedWidgets);
      pastedWidgets.forEach(widget => {
        selectedWidgetKeys.add(widget.id);
        document.querySelector(`.slide-widget[data-widget-id="${widget.id}"]`)?.classList.add('is-selected');
      });
      if (selectedWidgetId) showWidgetEditor(selectedWidgetId);
      else showDefaultPanel();
      refreshRevealWidgets();
      changed = pastedWidgets.length > 0 || changed;
    }
    if (changed) {
      clearStructureCellSelection();
      syncUnifiedLayerStyles(slide, canvas);
      saveDeck();
      updateAlignmentToolbar();
    }
    if (objectClipboard === clipboard) objectClipboard.cut = false;
  }

  function deleteCurrentObjectSelection() {
    let changed = false;
    const canvas = currentFabricCanvas();
    if (canvas && !isTypingInFabric(canvas)) {
      const active = canvas.getActiveObjects();
      if (active.length) {
        suppressCanvasSave = true;
        try {
          canvas.discardActiveObject();
          active.forEach(obj => canvas.remove(obj));
        } finally {
          suppressCanvasSave = false;
        }
        canvas.requestRenderAll();
        syncCurrentSlideCanvas({ history: false });
        changed = true;
      }
    }
    if (deleteSelectedWidget({ history: false })) changed = true;
    if (changed) saveDeck();
    return changed;
  }

  function enlivenFabricObjects(jsonObjects) {
    const Fabric = f();
    return new Promise(resolve => {
      const done = objects => resolve(objects || []);
      const result = Fabric.util.enlivenObjects(jsonObjects.map(obj => clone(obj)), done);
      if (result && typeof result.then === 'function') result.then(done);
    });
  }

  function getWidget(widgetId) {
    for (const group of deck.groups) {
      for (const slide of group.slides) {
        slide.widgets = normalizeWidgets(slide.widgets);
        const widget = slide.widgets.find(item => item.id === widgetId);
        if (widget) return { slide, widget };
      }
    }
    return {};
  }

  function selectWidget(widgetId) {
    const canvas = currentFabricCanvas();
    if (canvas) {
      canvas.discardActiveObject();
      canvas.requestRenderAll();
    }
    hideObjectToolbar();
    selectedWidgetId = widgetId;
    selectedWidgetKeys.clear();
    document.querySelectorAll('.slide-widget.is-selected').forEach(el => el.classList.remove('is-selected'));
    const el = document.querySelector(`.slide-widget[data-widget-id="${widgetId}"]`);
    selectedWidgetKeys.add(widgetId);
    if (el) el.classList.add('is-selected');
    showWidgetEditor(widgetId);
    updateAlignmentToolbar();
  }

  function clearWidgetSelection() {
    selectedWidgetId = null;
    selectedWidgetKeys.clear();
    document.querySelectorAll('.slide-widget.is-selected').forEach(el => el.classList.remove('is-selected'));
    if (codeEditorModal && !codeEditorModal.hidden) closeCodeEditorModal();
    showDefaultPanel();
    updateAlignmentToolbar();
  }

  function clearSlideObjectSelection() {
    // Clear before currentH/currentV changes so pending cell edits still commit
    // to their source slide. Cached canvases must not restore stale selections.
    clearStructureCellSelection();
    fabricCanvases.forEach(canvas => {
      if (!canvas.getActiveObject()) return;
      canvas.discardActiveObject();
      canvas.requestRenderAll();
    });
    textSelection = null;
    clearWidgetSelection();
    hideObjectToolbar();
  }

  function toggleWidgetSelection(widgetId) {
    const el = document.querySelector(`.slide-widget[data-widget-id="${widgetId}"]`);
    if (!el) return;
    const selecting = !el.classList.contains('is-selected');
    if (selecting) selectedWidgetKeys.add(widgetId); else selectedWidgetKeys.delete(widgetId);
    el.classList.toggle('is-selected', selecting);
    const ids = selectedWidgetIdsInCurrentSlide();
    selectedWidgetId = ids.length === 1 && !activeFabricObjects().length ? ids[0] : null;
    if (selectedWidgetId) showWidgetEditor(selectedWidgetId);
    else showDefaultPanel();
    updateAlignmentToolbar();
  }

  function selectedWidgetIdsInCurrentSlide() {
    const slide = getSlide();
    if (!slide) return [];
    const selectedIds = [...selectedWidgetKeys];
    if (selectedWidgetId && !selectedIds.includes(selectedWidgetId)) selectedIds.push(selectedWidgetId);
    const existingIds = new Set(normalizeWidgets(slide.widgets).map(widget => widget.id));
    return selectedIds.filter(id => existingIds.has(id));
  }

  function marqueePointForCanvas(canvas, nativeEvent) {
    const host = canvas?.upperCanvasEl?.closest?.('.fabric-host');
    const rect = host?.getBoundingClientRect?.();
    if (!rect || !rect.width || !rect.height || !nativeEvent) return null;
    return {
      x: ((nativeEvent.clientX - rect.left) / rect.width) * SLIDE_W,
      y: ((nativeEvent.clientY - rect.top) / rect.height) * SLIDE_H
    };
  }

  function selectionOverlayElement(slideId, selector) {
    return document.querySelector(`.asm-selection-overlay-layer[data-slide-id="${CSS.escape(slideId)}"] ${selector}`);
  }

  function updateMarqueeSelectionOverlay(slideId, start, end) {
    const box = selectionOverlayElement(slideId, '.asm-marquee-selection-box');
    if (!box || !start || !end) return;
    const left = Math.min(start.x, end.x);
    const top = Math.min(start.y, end.y);
    box.style.left = `${left}px`;
    box.style.top = `${top}px`;
    box.style.width = `${Math.abs(end.x - start.x)}px`;
    box.style.height = `${Math.abs(end.y - start.y)}px`;
    box.hidden = false;
  }

  function hideMarqueeSelectionOverlay(slideId) {
    const box = selectionOverlayElement(slideId, '.asm-marquee-selection-box');
    if (box) box.hidden = true;
  }

  function applyWidgetMarqueeSelection(canvas, slide, marquee) {
    if (!marquee?.start || !marquee.end) return;
    const left = Math.min(marquee.start.x, marquee.end.x);
    const top = Math.min(marquee.start.y, marquee.end.y);
    const right = Math.max(marquee.start.x, marquee.end.x);
    const bottom = Math.max(marquee.start.y, marquee.end.y);
    if (right - left < 4 && bottom - top < 4) {
      if (!marquee.additive) {
        clearWidgetSelection();
        clearStructureCellSelection();
      }
      return;
    }
    const layer = document.querySelector(`.widget-layer[data-slide-id="${CSS.escape(slide.id)}"]`);
    if (!layer) return;
    if (!marquee.additive) {
      selectedWidgetKeys.clear();
      layer.querySelectorAll('.slide-widget.is-selected').forEach(el => el.classList.remove('is-selected'));
      selectedWidgetId = null;
    }
    normalizeWidgets(slide.widgets).forEach(widget => {
      const intersects = window.AlgoStructureRenderer.intersectsSlideRect(widget, { left, top, right, bottom });
      if (!intersects) return;
      selectedWidgetKeys.add(widget.id);
      layer.querySelector(`.slide-widget[data-widget-id="${CSS.escape(widget.id)}"]`)?.classList.add('is-selected');
    });
    const ids = selectedWidgetIdsInCurrentSlide();
    selectedWidgetId = ids.length === 1 && activeFabricObjects().length === 0 ? ids[0] : null;
    if (selectedWidgetId) showWidgetEditor(selectedWidgetId);
    else showDefaultPanel();
    updateAlignmentToolbar();
  }

  function selectAllCurrentWidgets() {
    const slide = getSlide();
    if (!slide) return [];
    const ids = normalizeWidgets(slide.widgets).map(widget => widget.id);
    document.querySelectorAll(`.widget-layer[data-slide-id="${slide.id}"] .slide-widget`).forEach(el => {
      selectedWidgetKeys.add(el.dataset.widgetId);
      el.classList.add('is-selected');
    });
    selectedWidgetId = ids.length === 1 && !activeFabricObjects().length ? ids[0] : null;
    if (ids.length !== 1) showDefaultPanel();
    updateAlignmentToolbar();
    return ids;
  }

  // -----------------------------------------------------------------------------
  // 側欄編輯器與結構儲存
  // 依目前選取切換 code、LaTeX、table 或 structure 面板；欄位修改一律回寫 widget 後再重繪。
  // -----------------------------------------------------------------------------
  function showDefaultPanel() {
    if (customOverviewOpen) {
      showOverviewSidebarPanel();
      return;
    }
    if (ttsPanelIsExpanded()) {
      showOnlyTtsSidebar();
      return;
    }
    defaultToolPanel.hidden = false;
    if (overviewSidebarPanel) overviewSidebarPanel.hidden = true;
    latexEditorPanel.hidden = true;
    if (videoEditorPanel) videoEditorPanel.hidden = true;
    codeEditorPanel.hidden = true;
    if (structureEditorPanel) structureEditorPanel.hidden = true;
    if (tableEditorPanel) tableEditorPanel.hidden = true;
    setStructureEditorActive(false);
    hideAnimationEditor();
    updateAlgorithmEditButton();
    syncVideoPlayback();
  }

  function applyCodeFocusLines(code, focusLines, showLineNumbers) {
    const value = typeof focusLines === 'string' ? focusLines.trim() : '';
    code.classList.toggle('asm-hide-line-numbers', !showLineNumbers);
    if (value || showLineNumbers) code.setAttribute('data-line-numbers', value);
    else code.removeAttribute('data-line-numbers');
  }

  function showOverviewSidebarPanel() {
    defaultToolPanel.hidden = true;
    if (overviewSidebarPanel) overviewSidebarPanel.hidden = false;
    latexEditorPanel.hidden = true;
    if (videoEditorPanel) videoEditorPanel.hidden = true;
    codeEditorPanel.hidden = true;
    if (structureEditorPanel) structureEditorPanel.hidden = true;
    if (tableEditorPanel) tableEditorPanel.hidden = true;
    setStructureEditorActive(false);
    hideAnimationEditor();
  }

  function setStructureEditorActive(active) {
    const changed = document.body.classList.contains('structure-editor-active') !== active;
    document.body.classList.toggle('structure-editor-active', active);
    if (changed && reveal) setTimeout(() => reveal.layout(), 20);
  }

  function syncStructureEditorVisibility(widget) {
    const mode = widget?.structureMode || 'normal';
    if (structureTreeControls) structureTreeControls.hidden = mode !== 'binary_tree';
    if (structureLengthControl) structureLengthControl.hidden = ['matrix', 'binary_tree'].includes(mode);
    if (structureFrameBackgroundControls) structureFrameBackgroundControls.hidden = !['normal', 'matrix'].includes(mode);
    if (structureFrameBackgroundColorInput && structureFrameBackgroundEnabledInput) {
      structureFrameBackgroundColorInput.disabled = !structureFrameBackgroundEnabledInput.checked;
    }
  }

  function setStructureColorButton(button, color) {
    if (!button) return;
    const value = color || '#ffffff';
    button.dataset.color = value;
    button.style.setProperty('--structure-color', normalizeColor(value));
  }

  function populateStructureEditor(widget) {
    structureModeSelect.value = widget.structureMode || 'normal';
    if (structureNameInput) {
      structureNameInput.value = typeof widget.structureName === 'string'
        ? widget.structureName
        : defaultStructureName(widget.structureMode || 'normal');
    }
    if (structureTreeLayoutSelect) structureTreeLayoutSelect.value = widget.treeLayout || 'compact';
    if (structureTreeDirectionSelect) structureTreeDirectionSelect.value = widget.treeHorizontal ? 'horizontal' : 'vertical';
    setStructureColorButton(structureTreeArrowColorInput, widget.treeArrowColor || '#333333');
    structureIndexModeSelect.value = String(widget.indexMode ?? 0);
    structureIndexBaseSelect.value = String(widget.indexBase ?? 0);
    if (structureLengthInput) structureLengthInput.value = String(widget.structureMode === 'segment_tree'
      ? segmentDomainLength(widget)
      : Math.max(1, linearStructureValues(widget.content).length));
    structureItemsPerRowInput.value = String(widget.itemsPerRow ?? 0);
    structureGapInput.value = String(widget.gap ?? 0);
    structureCellSizeInput.value = String(widget.cellSize ?? 58);
    structureFontSizeInput.value = String(widget.fontSize ?? 18);
    structureBaseFillInput.value = widget.baseFill || '#f8fbfa';
    structureBorderColorInput.value = widget.borderColor || '#344247';
    structureTextColorInput.value = widget.textColor || '#1f282d';
    structureLineColorInput.value = widget.lineColor || '#66767b';
    structureAnnotationTextInput.value = widget.annotationText || '';
    if (structureFrameBackgroundEnabledInput) structureFrameBackgroundEnabledInput.checked = widget.frameBackgroundEnabled !== false;
    setStructureColorButton(structureFrameBackgroundColorInput, widget.frameBackgroundColor || DEFAULT_STRUCTURE_FRAME_BACKGROUND);
    syncStructureEditorVisibility(widget);
  }

  function enableTextInteractionCache(object) {
    if (!isTextObject(object) || object.isEditing || object.__asmTextInteractionCache) return;
    object.__asmTextInteractionCache = {
      objectCaching: object.objectCaching,
      noScaleCache: object.noScaleCache
    };
    object.set({ objectCaching: true, noScaleCache: true });
    object.dirty = true;
  }

  function restoreTextInteractionCache(canvas) {
    let changed = false;
    canvas.getObjects().forEach(object => {
      const previous = object.__asmTextInteractionCache;
      if (!previous) return;
      object.set(previous);
      delete object.__asmTextInteractionCache;
      object.dirty = true;
      changed = true;
    });
    if (changed) canvas.requestRenderAll();
  }

  function populateTableEditor(widget) {
    const tableData = normalizeTableData(widget.tableData, widget.content);
    if (tableRowsInput) tableRowsInput.value = String(tableData.length);
    if (tableColumnsInput) tableColumnsInput.value = String(tableData[0]?.length || 1);
    if (tableHeaderRowInput) tableHeaderRowInput.checked = widget.tableHeaderRow !== false;
    if (tableHeaderColumnInput) tableHeaderColumnInput.checked = widget.tableHeaderColumn === true;
    setStructureColorButton(tableHeaderFillInput, widget.tableHeaderFill || '#d9efeb');
    setStructureColorButton(tableBodyFillInput, widget.tableBodyFill || '#ffffff');
    setStructureColorButton(tableBorderColorInput, widget.tableBorderColor || '#344247');
    setStructureColorButton(tableTextColorInput, widget.tableTextColor || '#1f282d');
  }

  function updateSelectedStructure(patch, { history = true, preserveScale = true, persist = true } = {}) {
    const found = getWidget(selectedWidgetId);
    if (!found.widget || !isCellGridWidget(found.widget)) return;
    const preview = { ...found.widget, ...patch, structureFrameVersion: 4 };
    let size;
    if (preserveScale && window.AlgoStructureRenderer?.getNaturalSize) {
      const before = window.AlgoStructureRenderer.getNaturalSize(found.widget);
      const after = window.AlgoStructureRenderer.getNaturalSize(preview);
      // Editing a value/style with unchanged geometry must not refit the box,
      // round its dimensions or move a manually scaled legacy object.
      if (before.width === after.width && before.height === after.height) {
        updateSelectedWidget({ ...patch, structureFrameVersion: 4 }, { history, persist });
        return;
      }

      size = {
        width: after.width * found.widget.w / Math.max(1, before.width),
        height: after.height * found.widget.h / Math.max(1, before.height)
      };
    } else {
      size = constrainedStructureSize(preview);
    }
    let x = found.widget.x, y = found.widget.y;
    // Body dimensions exclude point/annotations. Style changes need no position correction.
    updateSelectedWidget({
      ...patch,
      structureFrameVersion: 4,
      w: size.width,
      h: size.height,
      x,
      y,
      manualSize: true
    }, { history, persist });
  }

  function updateSelectedStructureLength(rawLength) {
    const found = getWidget(selectedWidgetId);
    if (!found.widget || found.widget.type !== 'structure') return;
    const mode = found.widget.structureMode || 'normal';
    if (['matrix', 'table', 'binary_tree'].includes(mode)) return;
    const length = Math.max(1, Math.min(100, Math.round(Number(rawLength) || 1)));
    const values = linearStructureValues(found.widget.content);
    if (mode === 'segment_tree') {
      const normalizedValues = normalizeSegmentValues(values, length);
      if (segmentDomainLength(found.widget, values) === length && values.length === normalizedValues.length) {
        if (structureLengthInput) structureLengthInput.value = String(length);
        return;
      }
      updateSelectedStructure({
        segmentDomainLength: length,
        content: normalizedValues.join(', ')
      }, { preserveScale: true });
      if (structureLengthInput) structureLengthInput.value = String(length);
      return;
    }
    if (values.length === length) {
      if (structureLengthInput) structureLengthInput.value = String(length);
      return;
    }
    while (values.length < length) values.push('0');
    values.length = length;
    updateSelectedStructure({ content: values.join(', ') }, { preserveScale: true });
    if (structureLengthInput) structureLengthInput.value = String(length);
  }

  let structureLengthCommitTimer = null;
  function commitStructureLength(rawLength) {
    if (structureLengthCommitTimer) clearTimeout(structureLengthCommitTimer);
    structureLengthCommitTimer = null;
    updateSelectedStructureLength(rawLength);
  }

  function scheduleStructureLengthCommit() {
    if (structureLengthCommitTimer) clearTimeout(structureLengthCommitTimer);
    const rawLength = structureLengthInput?.value;
    if (!rawLength) return;
    const widgetId = selectedWidgetId;
    structureLengthCommitTimer = setTimeout(() => {
      structureLengthCommitTimer = null;
      if (selectedWidgetId === widgetId) updateSelectedStructureLength(rawLength);
    }, 300);
  }

  function hideStructureContextMenu() {
    if (!structureContextMenu) return;
    closeStructureStyleHoverPicker();
    structureContextMenu.hidden = true;
    structureContextMenu.replaceChildren();
    activeStructureContext = null;
  }

  function structureCellContext(widgetEl, cell) {
    if (!widgetEl || !cell) return null;
    const found = getWidget(widgetEl.dataset.widgetId);
    if (!found.widget || !isCellGridWidget(found.widget)) return null;
    const mode = found.widget.type === 'table' ? 'table' : (found.widget.structureMode || 'normal');
    const treeNode = cell.closest?.('[data-tree-node-id]');
    if (mode === 'binary_tree') {
      if (!treeNode) return null;
      const nodeId = treeNode.dataset.treeNodeId;
      const treeData = normalizeTreeData(found.widget.treeData, found.widget.content);
      return {
        widget: found.widget,
        cell,
        key: `tree:${nodeId}`,
        context: {
          widgetId: found.widget.id,
          mode,
          nodeId,
          value: treeData.nodes.find(node => node.id === nodeId)?.value || ''
        }
      };
    }
    if (mode === 'matrix' || mode === 'table') {
      const row = Math.max(0, Number(cell.dataset.matrixRow) || 0);
      const column = Math.max(0, Number(cell.dataset.matrixColumn) || 0);
      const rows = mode === 'table'
        ? normalizeTableData(found.widget.tableData, found.widget.content)
        : matrixStructureRows(found.widget.content);
      return {
        widget: found.widget,
        cell,
        key: `matrix:${row}:${column}`,
        context: {
          widgetId: found.widget.id,
          mode,
          row,
          column,
          value: rows[row]?.[column] || ''
        }
      };
    }
    const displayedIndex = Math.max(0, Number(cell.dataset.structureItemIndex) || 0);
    const itemIndex = displayedIndex;
    return {
      widget: found.widget,
      cell,
      key: `item:${displayedIndex}`,
      context: {
        widgetId: found.widget.id,
        mode,
        itemIndex,
        value: linearStructureValues(found.widget.content)[itemIndex] || ''
      }
    };
  }

  function structureCellForKey(widgetEl, key) {
    if (!widgetEl || !key) return null;
    const [kind, first, second] = key.split(':');
    if (kind === 'tree') {
      return widgetEl.querySelector(`[data-tree-node-id="${CSS.escape(first || '')}"] [data-structure-item-index]`);
    }
    if (kind === 'matrix') {
      return widgetEl.querySelector(`[data-matrix-row="${CSS.escape(first || '0')}"][data-matrix-column="${CSS.escape(second || '0')}"]`);
    }
    return widgetEl.querySelector(`[data-structure-item-index="${CSS.escape(first || '0')}"]`);
  }

  function restoreStructureCellSelection(widgetEl) {
    if (!selectedStructureCell || selectedStructureCell.widgetId !== widgetEl?.dataset.widgetId) return;
    for (const key of selectedStructureCell.keys || [selectedStructureCell.key]) {
      structureCellForKey(widgetEl, key)?.classList.add('is-structure-cell-selected');
    }
    updateStructureCellSelectionOverlay(widgetEl, structureCellForKey(widgetEl, selectedStructureCell.key));
  }

  function isAdditiveCellSelection(widgetEl) {
    return selectedStructureCell?.widgetId === widgetEl?.dataset.widgetId
      && activeFabricObjects().length === 0 && selectedWidgetIdsInCurrentSlide().length === 1;
  }

  function structureCellFromEvent(event, widgetEl) {
    if (!widgetEl?.classList.contains('structure-widget')) return null;
    // Convert the screen pointer to each cell's SVG coordinates. Screen AABBs
    // include empty corners under rotation/skew and cannot identify a cell.
    return [...widgetEl.querySelectorAll('[data-structure-item-index]')].find(cell => {
      const shape = cell.querySelector(':scope > rect') || cell;
      const matrix = shape.getScreenCTM?.();
      if (!matrix) return false;
      const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
      const box = shape.getBBox();
      return point.x >= box.x && point.x <= box.x + box.width
        && point.y >= box.y && point.y <= box.y + box.height;
    }) || null;
  }

  function selectedStructureStyleIndices(widgetId) {
    if (selectedStructureCell?.widgetId !== widgetId) return [];
    const widgetEl = document.querySelector(`section.present .structure-widget[data-widget-id="${CSS.escape(widgetId)}"]`);
    return [...new Set((selectedStructureCell.keys || [selectedStructureCell.key]).map(key => {
      const cell = structureCellForKey(widgetEl, key);
      return cell ? Number(cell.closest('[data-tree-index]')?.dataset.treeIndex ?? cell.dataset.structureItemIndex) : NaN;
    }).filter(Number.isInteger))];
  }

  function patchStructureCellsStyle(widget, indices, type, color) {
    return indices.reduce((styles, index) => patchStructureCellStyle({ cellStyles: styles }, index, type, color), widget.cellStyles);
  }

  function hideStructureCellSelectionOverlay() {
    document.querySelectorAll('.asm-structure-cell-selection-box').forEach(box => { box.hidden = true; });
  }

  function updateStructureCellSelectionOverlay(widgetEl, cell) {
    const slideId = widgetEl?.closest?.('.asm-slide')?.dataset.slideId;
    const frame = widgetEl?.closest?.('.asm-slide-frame-content');
    const target = cell?.querySelector?.(':scope > rect:first-of-type') || cell;
    const box = slideId && selectionOverlayElement(slideId, '.asm-structure-cell-selection-box');
    if (!frame || !target || !box) {
      hideStructureCellSelectionOverlay();
      return;
    }
    const frameRect = frame.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    if (!frameRect.width || !frameRect.height || !targetRect.width || !targetRect.height) {
      hideStructureCellSelectionOverlay();
      return;
    }
    const scaleX = SLIDE_W / frameRect.width;
    const scaleY = SLIDE_H / frameRect.height;
    hideStructureCellSelectionOverlay();
    const keys = selectedStructureCell?.widgetId === widgetEl.dataset.widgetId
      ? (selectedStructureCell.keys || [selectedStructureCell.key]) : [];
    const boxes = [...box.parentElement.querySelectorAll('.asm-structure-cell-selection-box')];
    keys.forEach((key, index) => {
      const selected = structureCellForKey(widgetEl, key);
      if (!selected) return;
      const shape = selected.querySelector(':scope > rect:first-of-type') || selected;
      const matrix = shape.getScreenCTM?.();
      if (!matrix) return;
      const bounds = shape.getBBox();
      const origin = new DOMPoint(bounds.x, bounds.y).matrixTransform(matrix);
      let overlay = boxes[index];
      if (!overlay) { overlay = box.cloneNode(false); box.parentElement.appendChild(overlay); }
      overlay.style.left = `${(origin.x - frameRect.left) * scaleX}px`;
      overlay.style.top = `${(origin.y - frameRect.top) * scaleY}px`;
      overlay.style.width = `${bounds.width}px`;
      overlay.style.height = `${bounds.height}px`;
      overlay.style.transformOrigin = '0 0';
      overlay.style.transform = `matrix(${matrix.a * scaleX},${matrix.b * scaleY},${matrix.c * scaleX},${matrix.d * scaleY},0,0)`;
      overlay.hidden = false;
    });
  }

  function clearStructureCellSelection({ closeEditor = true } = {}) {
    hideStructureContextMenu();
    if (structureCellClickTimer) clearTimeout(structureCellClickTimer);
    structureCellClickTimer = null;
    document.querySelectorAll('.is-structure-cell-selected').forEach(cell => {
      cell.classList.remove('is-structure-cell-selected');
    });
    hideStructureCellSelectionOverlay();
    selectedStructureCell = null;
    if (closeEditor) closeStructureInlineEditor(true);
  }

  function selectStructureCell(widgetEl, cell, modifiers = {}) {
    const details = structureCellContext(widgetEl, cell);
    if (!details) return null;
    if (details.widget.type === 'table') {
      clearStructureCellSelection();
      return details;
    }
    closeStructureStyleHoverPicker();
    const previous = selectedStructureCell?.widgetId === details.widget.id ? selectedStructureCell : null;
    const items = [...widgetEl.querySelectorAll('[data-structure-item-index]')]
      .map(item => structureCellContext(widgetEl, item)).filter(Boolean);
    const { keys, anchor } = window.ASMSlideCellInteractions.selectKeys(details, previous, items, modifiers);
    document.querySelectorAll('.is-structure-cell-selected').forEach(item => {
      item.classList.remove('is-structure-cell-selected');
    });
    if (!keys.length) { clearStructureCellSelection(); return details; }
    selectedStructureCell = { widgetId: details.widget.id, key: keys.includes(details.key) ? details.key : keys.at(-1), keys, anchor };
    restoreStructureCellSelection(widgetEl);
    return details;
  }

  function positionStructureInlineEditor(editor, widgetEl, cell, widget) {
    const cellRectElement = cell.querySelector(':scope > rect') || cell.querySelector('rect') || cell;
    const cellRect = cellRectElement.getBoundingClientRect();
    const hostRect = editor.parentElement.getBoundingClientRect();
    const scaleX = widget.w / Math.max(1, hostRect.width);
    const scaleY = widget.h / Math.max(1, hostRect.height);
    const left = (cellRect.left - hostRect.left) * scaleX;
    const top = (cellRect.top - hostRect.top) * scaleY;
    const width = Math.max(18, cellRect.width * scaleX);
    const height = Math.max(18, cellRect.height * scaleY);
    editor.style.left = `${left}px`;
    editor.style.top = `${top}px`;
    editor.style.width = `${width}px`;
    editor.style.height = `${height}px`;
    editor.style.fontSize = `${Math.max(8, Math.min(Number(widget.fontSize) || 18, height * 0.52))}px`;
  }

  const cellInteractions = window.ASMSlideCellInteractions.create({
    enabled: () => document.body.classList.contains('asm-edit-mode') && !isOverviewEditing()
      && !isTypingInFabric(currentFabricCanvas()),
    selected: () => {
      if (!selectedStructureCell || selectedStructureCell.widgetId !== selectedWidgetId) return null;
      const widgetEl = document.querySelector(`section.present .structure-widget[data-widget-id="${CSS.escape(selectedWidgetId)}"]`);
      return structureCellContext(widgetEl, structureCellForKey(widgetEl, selectedStructureCell.key));
    },
    edit: details => openStructureInlineEditor(details.cell.closest('.structure-widget'), details.cell),
    write: (details, value) => {
      const context = { ...details.context, value };
      if (context.mode === 'binary_tree') applyTreeContextAction('tree-save', context, details.widget);
      else if (context.mode === 'matrix' || context.mode === 'table') applyMatrixContextAction('matrix-save', context, details.widget);
      else applyItemContextAction('item-save', context, details.widget);
    }
  });

  function closeStructureInlineEditor(commit = true) {
    const editor = activeStructureInlineEditor;
    if (!editor || editor.closing) return;
    editor.closing = true;
    activeStructureInlineEditor = null;
    const value = editor.value ? editor.value() : editor.input.value;
    if (editor.dispose) editor.dispose(commit);
    else editor.input.remove();
    if (editor.appearance) {
      editor.appearance.host.remove();
      if (editor.appearance.text) editor.appearance.text.style.visibility = editor.appearance.visibility;
    }
    if (!commit) return;
    const found = getWidget(editor.context.widgetId);
    if (!found.widget) return;
    cellInteractions.commit({ context: editor.context, widget: found.widget }, value);
  }

  function openStructureInlineEditor(widgetEl, cell, caretEvent = null) {
    const caretClientX = typeof caretEvent === 'number' ? caretEvent : caretEvent?.clientX;
    if (!document.body.classList.contains('asm-edit-mode')) return false;
    hideStructureContextMenu();
    const details = structureCellContext(widgetEl, cell);
    if (!details) return false;
    if (structureCellClickTimer) clearTimeout(structureCellClickTimer);
    structureCellClickTimer = null;
    closeStructureInlineEditor(true);
    selectWidget(details.widget.id);
    if (details.widget.type === 'table') clearStructureCellSelection();
    const selected = details.widget.type === 'table' ? details : selectStructureCell(widgetEl, cell) || details;
    if (selected.widget.type === 'table') {
      hideStructureCellSelectionOverlay();
      window.getSelection()?.removeAllRanges();
      activeStructureInlineEditor = { ...window.ASMSlideTableTextEditor.create({
        cell: selected.cell, value: selected.context.value,
        event: typeof caretEvent === 'object' ? caretEvent : null,
        placeCaret: placeTextCaret, refreshCaret: refreshEditingTextCursor,
        commit: () => closeStructureInlineEditor(true)
      }), context: selected.context, key: selected.key, closing: false };
      return true;
    }
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'structure-inline-value-input';
    input.value = selected.context.value;
    input.setAttribute('aria-label', 'Edit structure value');
    (widgetEl.querySelector('.structure-content') || widgetEl).appendChild(input);
    const appearance = positionStructureInlineEditor(input, widgetEl, selected.cell, selected.widget);
    const editor = { input, appearance, context: selected.context, key: selected.key, closing: false };
    activeStructureInlineEditor = editor;
    ['mousedown', 'pointerdown', 'click', 'dblclick'].forEach(type => {
      input.addEventListener(type, event => event.stopPropagation());
    });
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === 'Escape') {
        event.preventDefault();
        input.blur();
      }
    });
    input.addEventListener('blur', () => closeStructureInlineEditor(true));
    input.focus();
    input.select();
    const placeCaret = clientX => {
      if (!Number.isFinite(clientX)) return;
      const rect = input.getBoundingClientRect();
      const style = getComputedStyle(input);
      const ctx = document.createElement('canvas').getContext('2d');
      ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      const padding = parseFloat(style.paddingLeft) || 0;
      const width = ctx.measureText(input.value).width;
      const contentWidth = input.clientWidth - padding - (parseFloat(style.paddingRight) || 0);
      const offset = style.textAlign === 'center' ? (contentWidth - width) / 2
        : style.textAlign === 'right' ? contentWidth - width : 0;
      const x = (clientX - rect.left) * input.offsetWidth / rect.width - padding - offset;
      let position = 0, distance = Math.abs(x);
      for (let index = 0; index < input.value.length;) {
        index += String.fromCodePoint(input.value.codePointAt(index)).length;
        const next = Math.abs(ctx.measureText(input.value.slice(0, index)).width - x);
        if (next < distance) { position = index; distance = next; }
      }
      input.setSelectionRange(position, position);
    };
    placeCaret(caretClientX);
    return true;
  }

  function structureContextButton(label, action, disabled = false) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.structureAction = action;
    button.textContent = label;
    button.disabled = disabled;
    button.setAttribute('role', 'menuitem');
    return button;
  }

  function structureStyleIcon(type, color) {
    if (type === 'annotation') {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('class', 'structure-style-icon');
      svg.setAttribute('width', '22');
      svg.setAttribute('height', '30');
      svg.setAttribute('viewBox', '0 0 22 30');
      svg.style.setProperty('--style-color', color);
      svg.style.color = 'var(--style-color)';
      svg.innerHTML = '<rect x="6" y="1" width="10" height="10" fill="#bfe8f7" stroke="currentColor"/><path d="M11 11v17m-3-5 3 5 3-5" fill="none" stroke="currentColor"/>';
      return svg;
    }
    const icon = document.createElement('span');
    icon.className = `structure-style-icon style-icon ${type}`;
    icon.style.setProperty('--style-color', color);
    return icon;
  }

  function openStructureStyleToolbar(widgetId) {
    const widgetEl = document.querySelector(`section.present .structure-widget[data-widget-id="${CSS.escape(widgetId)}"]`);
    const cell = structureCellForKey(widgetEl, selectedStructureCell?.key);
    const found = getWidget(widgetId);
    if (!cell || !found.widget || !document.body.classList.contains('asm-edit-mode')) return;
    if (found.widget.type === 'table') {
      hideStructureContextMenu();
      return;
    }
    const index = Number(cell.closest('[data-tree-index]')?.dataset.treeIndex ?? cell.dataset.structureItemIndex);
    if (!Number.isInteger(index)) return;
    const selectedIndices = selectedStructureStyleIndices(widgetId);
    if (!selectedIndices.length) return;
    structureContextMenu.replaceChildren();
    activeStructureContext = null;
    structureContextMenu.classList.add('structure-cell-style-toolbar');
    const styleTypes = [['highlight', 'Highlight'], ['focus', 'Focus'], ['point', 'Point'], ['mark', 'Mark'], ['background', 'Background'], ['annotation', '註標箭頭']];
    let hasSelectedStyle = false;
    for (const [type, label] of styleTypes) {
      const indices = new Set(window.AlgoStructureRenderer.parseIndices(found.widget[`${type}Indices`]));
      const binding = structureColorBindings.find(item => item.style === type);
      const activeCount = selectedIndices.filter(item => indices.has(item)
        || typeof found.widget.cellStyles?.[String(item)]?.[type] === 'string').length;
      const isActive = activeCount === selectedIndices.length;
      hasSelectedStyle ||= activeCount > 0;
      const button = document.createElement('button');
      button.type = 'button'; button.title = label; button.setAttribute('aria-label', label);
      button.dataset.structureStyleType = type;
      button.setAttribute('aria-pressed', activeCount > 0 && !isActive ? 'mixed' : String(isActive));
      const currentColor = structureCellStyleColor(found.widget, index, type, binding);
      const icon = structureStyleIcon(type, rememberedStyleColor(currentColor, type));
      icon.setAttribute('aria-hidden', 'true');
      button.appendChild(icon);
      button.addEventListener('click', () => {
        const current = getWidget(widgetId).widget;
        if (!current) return;
        const currentIndices = new Set(window.AlgoStructureRenderer.parseIndices(current[`${type}Indices`]));
        const currentlyActive = selectedIndices.every(item => currentIndices.has(item)
          || typeof current.cellStyles?.[String(item)]?.[type] === 'string');
        const patch = {};
        if (currentlyActive) {
          selectedIndices.forEach(item => currentIndices.delete(item));
          patch[`${type}Indices`] = [...currentIndices].sort((a, b) => a - b).join(',');
          patch.cellStyles = patchStructureCellsStyle(current, selectedIndices, type, null);
          if (activeStructureStyleCell?.widgetId === widgetId
            && activeStructureStyleCell.index === index
            && activeStructureStyleCell.type === type) {
            closeStructureStyleHoverPicker();
          }
        } else {
          selectedIndices.forEach(item => currentIndices.add(item));
          patch[`${type}Indices`] = [...currentIndices].sort((a, b) => a - b).join(',');
          const defaultColor = rememberedStyleColor(structureCellStyleColor(current, index, type, binding), type);
          // Enabling a mixed selection fills only unstyled cells. Existing
          // explicit colors remain intact until the user picks a batch color.
          const newlyEnabled = selectedIndices.filter(item => !window.AlgoStructureRenderer
            .parseIndices(current[`${type}Indices`]).includes(item)
            && typeof current.cellStyles?.[String(item)]?.[type] !== 'string');
          patch.cellStyles = patchStructureCellsStyle(current, newlyEnabled, type, defaultColor);
        }
        updateSelectedStructure(patch, { preserveScale: true });
        openStructureStyleToolbar(widgetId);
      });
      button.addEventListener('pointerenter', () => {
        const current = getWidget(widgetId).widget;
        const activeIndices = new Set(window.AlgoStructureRenderer.parseIndices(current?.[`${type}Indices`]));
        const active = selectedIndices.some(item => activeIndices.has(item)
          || typeof current?.cellStyles?.[String(item)]?.[type] === 'string');
        if (!active || !binding) {
          scheduleStructureStylePickerClose(0);
          return;
        }
        cancelStructureStylePickerClose();
        openIro(binding.target, button, { widgetId, index, indices: selectedIndices, type }, { forceOpen: true, hoverMode: true });
      });
      button.addEventListener('pointerleave', event => {
        if (iroPopup.contains(event.relatedTarget)) return;
        scheduleStructureStylePickerClose();
      });
      structureContextMenu.appendChild(button);
    }
    if (hasSelectedStyle) {
      const clearButton = document.createElement('button');
      clearButton.type = 'button';
      clearButton.className = 'structure-clear-cell-styles';
      clearButton.title = '清除格子樣式';
      clearButton.setAttribute('aria-label', '清除格子樣式');
      clearButton.textContent = '×';
      clearButton.addEventListener('click', () => {
        const patch = {};
        styleTypes.forEach(([type]) => {
          const remaining = window.AlgoStructureRenderer.parseIndices(getWidget(widgetId).widget[`${type}Indices`])
            .filter(item => !selectedIndices.includes(item));
          patch[`${type}Indices`] = remaining.join(',');
        });
        patch.cellStyles = styleTypes.reduce(
          (styles, [type]) => patchStructureCellsStyle({ cellStyles: styles }, selectedIndices, type, null),
          getWidget(widgetId).widget.cellStyles
        );
        updateSelectedStructure(patch, { preserveScale: true });
        openStructureStyleToolbar(widgetId);
      });
      structureContextMenu.appendChild(clearButton);
    }
    if (selectedIndices.some(item => window.AlgoStructureRenderer.parseIndices(found.widget.annotationIndices).includes(item))) {
      const input = document.createElement('input');
      input.type = 'text'; input.maxLength = 80; input.placeholder = '註標文字';
      input.setAttribute('aria-label', '此格註標文字');
      input.value = found.widget.annotationLabels?.[index] || '';
      input.addEventListener('input', () => {
        const labels = { ...getWidget(widgetId).widget.annotationLabels };
        selectedIndices.forEach(item => { if (input.value) labels[item] = input.value; else delete labels[item]; });
        updateSelectedStructure({ annotationLabels: labels }, { preserveScale: true });
      });
      input.addEventListener('keydown', event => { event.stopPropagation(); if (event.key === 'Enter') { event.preventDefault(); input.blur(); } });
      structureContextMenu.appendChild(input);
    }
    const rect = (cell.querySelector(':scope > rect') || cell).getBoundingClientRect();
    structureContextMenu.hidden = false;
    const menu = structureContextMenu.getBoundingClientRect();
    // Stay above the grid, not merely above the selected cell: for a lower
    // matrix/tree row the old position covered cells users need to click next.
    const gridTop = Math.min(rect.top, widgetEl.getBoundingClientRect().top);
    positionStructureContextMenu(rect.left + rect.width / 2 - menu.width / 2, gridTop - menu.height - 8);
  }

  function positionStructureContextMenu(clientX, clientY) {
    const margin = 8;
    structureContextMenu.hidden = false;
    structureContextMenu.style.left = `${clientX}px`;
    structureContextMenu.style.top = `${clientY}px`;
    const rect = structureContextMenu.getBoundingClientRect();
    const left = Math.max(margin, Math.min(clientX, window.innerWidth - rect.width - margin));
    const top = Math.max(margin, Math.min(clientY, window.innerHeight - rect.height - margin));
    structureContextMenu.style.left = `${left}px`;
    structureContextMenu.style.top = `${top}px`;
  }

  // -----------------------------------------------------------------------------
  // 結構格子選取與內容功能表
  // 從 SVG cell 的穩定資料屬性還原邏輯位置，讓樹、矩陣與線性結構共享新增、刪除與樣式操作。
  // -----------------------------------------------------------------------------
  function openStructureContextMenu(event) {
    if (!document.body.classList.contains('asm-edit-mode') || !structureContextMenu) return;
    const widgetEl = widgetAtEvent(event);
    if (!widgetEl) return;
    const found = getWidget(widgetEl.dataset.widgetId);
    if (!found.widget || !isCellGridWidget(found.widget)) return;
    const mode = found.widget.structureMode || 'normal';
    const cell = structureCellFromEvent(event, widgetEl);
    const treeNode = event.target.closest?.('[data-tree-node-id]') || cell?.closest('[data-tree-node-id]');
    if ((mode === 'binary_tree' && !treeNode) || (mode !== 'binary_tree' && !cell)) return;
    const editableCell = cell || treeNode?.querySelector('[data-structure-item-index]');
    const details = structureCellContext(widgetEl, editableCell);
    if (!details) return;

    event.preventDefault();
    event.stopPropagation();
    selectWidget(found.widget.id);
    selectStructureCell(widgetEl, editableCell);
    structureContextMenu.classList.remove('structure-cell-style-toolbar');
    structureContextMenu.replaceChildren();
    if (mode === 'binary_tree') {
      const nodeId = details.context.nodeId;
      const treeData = normalizeTreeData(found.widget.treeData, found.widget.content);
      activeStructureContext = { ...details.context, cellKey: details.key };
      structureContextMenu.append(
        structureContextButton('Edit value', 'tree-edit'),
        structureContextButton('Add node', 'tree-add'),
        structureContextButton('Delete node', 'tree-delete', nodeId === treeData.rootId)
      );
    } else if (mode === 'matrix' || mode === 'table') {
      activeStructureContext = { ...details.context, cellKey: details.key };
      structureContextMenu.append(
        structureContextButton('Edit value', 'matrix-edit'),
        structureContextButton('Add row above', 'matrix-row-before'),
        structureContextButton('Add row below', 'matrix-row-after'),
        structureContextButton('Add column left', 'matrix-column-before'),
        structureContextButton('Add column right', 'matrix-column-after'),
        structureContextButton('Delete row', 'matrix-row-delete'),
        structureContextButton('Delete column', 'matrix-column-delete')
      );
    } else if (mode === 'segment_tree') {
      activeStructureContext = { ...details.context, cellKey: details.key };
      structureContextMenu.append(structureContextButton('Edit value', 'item-edit'));
    } else {
      activeStructureContext = { ...details.context, cellKey: details.key };
      structureContextMenu.append(
        structureContextButton('Edit value', 'item-edit'),
        structureContextButton('Add before', 'item-before'),
        structureContextButton('Add after', 'item-after'),
        structureContextButton('Delete item', 'item-delete')
      );
    }
    positionStructureContextMenu(event.clientX, event.clientY);
  }

  function commitTreeStructure(widget, treeData) {
    const normalized = normalizeTreeData(treeData, widget.content);
    const content = treeContentSummary(normalized);
    updateSelectedStructure({ treeData: normalized, content }, { preserveScale: true });
  }

  function applyTreeContextAction(action, context, widget) {
    const treeData = normalizeTreeData(widget.treeData, widget.content);
    const node = treeData.nodes.find(item => item.id === context.nodeId);
    if (!node) return;
    if (action === 'tree-save') {
      node.value = context.value;
    } else if (action === 'tree-add') {
      const childEdges = treeData.edges.filter(edge => edge.from === node.id);
      const id = randomId();
      treeData.nodes.push({ id, value: '0' });
      treeData.edges.push({
        from: node.id,
        to: id,
        slot: childEdges.length === 0 ? 'left' : (childEdges.length === 1 ? 'right' : 'child'),
        order: childEdges.length
      });
    } else if (action === 'tree-delete' && node.id !== treeData.rootId) {
      const removed = new Set();
      const collect = id => {
        if (removed.has(id)) return;
        removed.add(id);
        treeData.edges.filter(edge => edge.from === id).forEach(edge => collect(edge.to));
      };
      collect(node.id);
      treeData.nodes = treeData.nodes.filter(item => !removed.has(item.id));
      treeData.edges = treeData.edges.filter(edge => !removed.has(edge.from) && !removed.has(edge.to));
    } else {
      return;
    }
    commitTreeStructure(widget, treeData);
  }

  function applyMatrixContextAction(action, context, widget) {
    const isTable = widget.type === 'table' || widget.structureMode === 'table';
    const rows = isTable
      ? normalizeTableData(widget.tableData, widget.content)
      : matrixStructureRows(widget.content);
    const columns = Math.max(1, ...rows.map(row => row.length));
    rows.forEach(row => { while (row.length < columns) row.push(''); });
    const row = Math.min(context.row, rows.length - 1);
    const column = Math.min(context.column, columns - 1);
    if (action === 'matrix-save') {
      rows[row][column] = context.value;
    } else if (action === 'matrix-row-before' || action === 'matrix-row-after') {
      if (isTable && rows.length >= 20) return;
      const insertAt = row + (action === 'matrix-row-after' ? 1 : 0);
      rows.splice(insertAt, 0, Array(columns).fill(isTable ? '' : '0'));
    } else if (action === 'matrix-column-before' || action === 'matrix-column-after') {
      if (isTable && columns >= 12) return;
      const insertAt = column + (action === 'matrix-column-after' ? 1 : 0);
      rows.forEach(item => item.splice(insertAt, 0, isTable ? '' : '0'));
    } else if (action === 'matrix-row-delete') {
      if (rows.length === 1) {
        rows[0] = Array(columns).fill(isTable ? '' : '0');
      } else {
        rows.splice(row, 1);
      }
    } else if (action === 'matrix-column-delete') {
      if (columns === 1) {
        rows.forEach(item => { item[0] = isTable ? '' : '0'; });
      } else {
        rows.forEach(item => item.splice(column, 1));
      }
    } else {
      return;
    }
    const content = isTable ? tableContentSummary(rows) : matrixStructureContent(rows);
    if (!isTable) {
      updateSelectedStructure({ content }, { preserveScale: true });
      return;
    }
    updateSelectedStructure({ tableData: rows, content }, { preserveScale: true });
  }

  function applyItemContextAction(action, context, widget) {
    const values = linearStructureValues(widget.content);
    if (!values.length) values.push('0');
    const index = Math.min(context.itemIndex, values.length - 1);
    if (action === 'item-save') {
      values[index] = context.value;
    } else if (action === 'item-before' || action === 'item-after') {
      values.splice(index + (action === 'item-after' ? 1 : 0), 0, '0');
    } else if (action === 'item-delete') {
      if (values.length === 1) values[0] = '0';
      else values.splice(index, 1);
    } else {
      return;
    }
    const content = values.join(', ');
    updateSelectedStructure({ content }, { preserveScale: true });
  }

  function handleStructureContextAction(event) {
    const button = event.target.closest?.('[data-structure-action]');
    if (!button || button.disabled || !activeStructureContext) return;
    event.preventDefault();
    event.stopPropagation();
    const context = activeStructureContext;
    const action = button.dataset.structureAction;
    if (action === 'context-cancel') {
      hideStructureContextMenu();
      return;
    }
    if (action.endsWith('-edit')) {
      const widgetSelector = `.structure-widget[data-widget-id="${CSS.escape(context.widgetId)}"]`;
      const widgetEl = document.querySelector(`section.present ${widgetSelector}`) || document.querySelector(widgetSelector);
      const cell = structureCellForKey(widgetEl, context.cellKey);
      hideStructureContextMenu();
      if (widgetEl && cell) openStructureInlineEditor(widgetEl, cell);
      return;
    }
    if (action.endsWith('-save')) {
      context.value = structureContextMenu.querySelector('input')?.value || '';
    }
    const found = getWidget(context.widgetId);
    if (!found.widget) {
      hideStructureContextMenu();
      return;
    }
    if (context.mode === 'binary_tree') applyTreeContextAction(action, context, found.widget);
    else if (context.mode === 'matrix' || context.mode === 'table') applyMatrixContextAction(action, context, found.widget);
    else applyItemContextAction(action, context, found.widget);
    hideStructureContextMenu();
  }

  // -----------------------------------------------------------------------------
  // 側欄的動畫區塊：編輯動畫、輸入與 RUN
  // 輸入直接寫回投影片的動畫資料；改完約 1.5 秒或離開輸入框時自動重新執行（只改輸入時伺服器
  // 重用快取的執行檔，不重新編譯）。失敗時保留原動畫，並在 RUN 旁提示到「編輯動畫」查看。
  // -----------------------------------------------------------------------------
  const slideRunStates = new Map();
  const pendingSlideReruns = new Set();
  const runningSlideAnimations = new Set();
  const ALGORITHM_AUTO_RUN_MS = 1500;
  let algorithmInputSaveTimer = null;
  let algorithmAutoRunTimer = null;

  function slideRunState(slide) {
    if (!slide) return { state: 'current' };
    if (runningSlideAnimations.has(slide.id)) return { state: 'running' };
    const saved = slideRunStates.get(slide.id);
    if (saved) return saved;
    const queued = progressiveRebuildSession?.entries.find(entry => entry.slide.id === slide.id);
    if (queued && ['pending', 'running'].includes(queued.state)) return { state: 'running' };
    if (slide.animation?.rebuildError) return { state: 'error', message: slide.animation.rebuildError };
    return { state: 'current' };
  }

  // 只保存執行配方的投影片沒有動畫結果，mode 會正規化成 legacy；真正的舊版腳本動畫是帶 scriptContent 的。
  function slideIsRunnable(slide) {
    const animation = slide?.animation;
    return slide?.kind === 'algorithm-animation' && Boolean(animation?.code?.trim())
      && !(animation.mode !== 'trace' && animation.scriptContent?.trim());
  }

  function renderAlgorithmRunState(slide = getSlide()) {
    if (!algorithmSidebarBlock || slide?.kind !== 'algorithm-animation' || slide !== getSlide()) return;
    const { state, message = '' } = slideRunState(slide);
    const runnable = slideIsRunnable(slide);
    algorithmSidebarBlock.dataset.runState = state;
    if (algorithmSlideRunBtn) {
      algorithmSlideRunBtn.disabled = state === 'running' || !runnable;
      algorithmSlideRunBtn.classList.toggle('loading', state === 'running');
      algorithmSlideRunBtn.setAttribute('aria-busy', String(state === 'running'));
      algorithmSlideRunBtn.title = runnable
        ? '用這張投影片的程式與輸入重新執行'
        : '這張投影片還沒有可執行的程式；請先到「編輯動畫」撰寫';
    }
    if (algorithmSlideStatus) {
      algorithmSlideStatus.textContent = !runnable ? '請先到「編輯動畫」撰寫程式'
        : { current: '已是最新', stale: '輸入已修改，動畫尚未更新', running: '更新動畫中…', error: '' }[state] || '';
    }
    if (algorithmSlideError) {
      algorithmSlideError.hidden = state !== 'error';
      const detail = String(message || '').split('\n').map(line => line.trim()).find(Boolean) || '';
      algorithmSlideError.querySelector('code').textContent = detail;
      algorithmSlideError.querySelector('code').title = String(message || '');
    }
    if (algorithmEditAlert) algorithmEditAlert.hidden = state !== 'error';
  }

  function setSlideRunState(slide, state, message = '') {
    if (!slide) return;
    if (state === 'current') slideRunStates.delete(slide.id);
    else slideRunStates.set(slide.id, { state, message });
    renderAlgorithmRunState(slide);
  }

  function updateAlgorithmEditButton() {
    const slide = getSlide();
    const isAlgorithm = slide?.kind === 'algorithm-animation';
    if (algorithmSidebarBlock) algorithmSidebarBlock.hidden = !isAlgorithm;
    if (!isAlgorithm) return;
    if (algorithmSlideInput && document.activeElement !== algorithmSlideInput) {
      algorithmSlideInput.value = slide.animation?.input || '';
    }
    renderAlgorithmRunState(slide);
  }

  function algorithmFrameForSlide(slide) {
    return document.querySelector(`section.asm-slide[data-slide-id="${slide?.id}"] .algorithm-slide-frame`);
  }

  // 輸入改了就讓畫布上的紅點亮起（動畫需要更新），並讓編輯動畫頁看到同一份輸入。
  function postAlgorithmInputToFrame(slide) {
    const frame = algorithmFrameForSlide(slide);
    frame?.contentWindow?.postMessage({ type: 'asm-runtime-set-input', input: slide.animation?.input || '' },
      window.location.origin);
  }

  function scheduleAlgorithmAutoRun(slide, delay = ALGORITHM_AUTO_RUN_MS) {
    clearTimeout(algorithmAutoRunTimer);
    algorithmAutoRunTimer = setTimeout(() => {
      algorithmAutoRunTimer = null;
      if (getSlideById(slide.id) !== slide || slideRunState(slide).state !== 'stale') return;
      requestSlideRun(slide);
    }, Math.max(0, delay));
  }

  async function requestSlideRun(slide) {
    clearTimeout(algorithmAutoRunTimer);
    if (!slideIsRunnable(slide)) return;
    if (runningSlideAnimations.has(slide.id)) {
      // 執行中又改了輸入：這次完成後以最新內容再跑一次。
      pendingSlideReruns.add(slide.id);
      return;
    }
    await runSlideAnimation(algorithmFrameForSlide(slide), slide);
    if (pendingSlideReruns.delete(slide.id) && getSlideById(slide.id) === slide) await requestSlideRun(slide);
  }

  function bindAlgorithmSidebar() {
    algorithmSlideInput?.addEventListener('input', () => {
      const slide = getSlide();
      if (slide?.kind !== 'algorithm-animation') return;
      slide.animation ||= normalizeAlgorithmAnimation();
      slide.animation.input = algorithmSlideInput.value;
      setSlideRunState(slide, 'stale');
      postAlgorithmInputToFrame(slide);
      clearTimeout(algorithmInputSaveTimer);
      algorithmInputSaveTimer = setTimeout(() => saveDeck({ history: false }), 400);
      scheduleAlgorithmAutoRun(slide);
    });
    // 一次輸入完成（離開輸入框）記成一筆復原歷史，並立刻執行尚未更新的修改。
    algorithmSlideInput?.addEventListener('change', () => {
      clearTimeout(algorithmInputSaveTimer);
      saveDeck();
    });
    algorithmSlideInput?.addEventListener('blur', () => {
      const slide = getSlide();
      if (slide && slideRunState(slide).state === 'stale') scheduleAlgorithmAutoRun(slide, 0);
    });
    algorithmSlideRunBtn?.addEventListener('click', () => {
      const slide = getSlide();
      if (slide?.kind === 'algorithm-animation') requestSlideRun(slide);
    });
    document.getElementById('algorithmSlideErrorOpen')?.addEventListener('click', () => {
      const slide = getSlide();
      if (slide?.kind === 'algorithm-animation') openAlgorithmEditor(slide.id);
    });
  }

  // -----------------------------------------------------------------------------
  // 物件層級與動畫屬性
  // 將 Fabric 及 widget 映射成單一圖層清單；調整順序後同時更新 DOM z-index 與序列化欄位。
  // -----------------------------------------------------------------------------
  function showWidgetEditor(widgetId) {
    if (ttsPanelIsExpanded()) {
      showOnlyTtsSidebar();
      return;
    }
    const found = getWidget(widgetId);
    if (!found.widget) return;
    defaultToolPanel.hidden = true;
    if (overviewSidebarPanel) overviewSidebarPanel.hidden = true;
    latexEditorPanel.hidden = found.widget.type !== 'latex';
    if (videoEditorPanel) videoEditorPanel.hidden = found.widget.type !== 'video';
    codeEditorPanel.hidden = found.widget.type !== 'code';
    if (structureEditorPanel) structureEditorPanel.hidden = found.widget.type !== 'structure';
    if (tableEditorPanel) tableEditorPanel.hidden = found.widget.type !== 'table';
    setStructureEditorActive(isCellGridWidget(found.widget));
    if (found.widget.type === 'latex') {
      latexFontSizeInput.value = Math.round(found.widget.fontSize || 34);
      latexEditorInput.value = found.widget.content;
    } else if (found.widget.type === 'code') {
      codeLanguageSelect.value = found.widget.language || 'cpp';
      codeFontSizeInput.value = Math.round(found.widget.fontSize || 21);
      codeFocusLinesInput.value = found.widget.focusLines || '';
      codeShowLineNumbersInput.checked = found.widget.showLineNumbers === true;
      if (codeEditorModalStatus) codeEditorModalStatus.textContent = `Editing code widget ${found.widget.id}`;
    } else if (found.widget.type === 'structure') {
      populateStructureEditor(found.widget);
      if (editorChrome) editorChrome.scrollTop = 0;
    } else if (found.widget.type === 'table') {
      populateTableEditor(found.widget);
      if (editorChrome) editorChrome.scrollTop = 0;
    } else if (found.widget.type === 'video') {
      populateVideoEditor(found.widget);
    }
    syncVideoPlayback();
    showAnimationEditor(found.widget);
  }

  function showFabricObjectEditor(obj) {
    if (!obj || obj.type === 'activeSelection') return;
    if (ttsPanelIsExpanded()) {
      showOnlyTtsSidebar();
      return;
    }
    defaultToolPanel.hidden = true;
    if (overviewSidebarPanel) overviewSidebarPanel.hidden = true;
    latexEditorPanel.hidden = true;
    if (videoEditorPanel) videoEditorPanel.hidden = true;
    codeEditorPanel.hidden = true;
    if (structureEditorPanel) structureEditorPanel.hidden = true;
    if (tableEditorPanel) tableEditorPanel.hidden = true;
    setStructureEditorActive(false);
    showAnimationEditor(obj);
  }

  function showAnimationEditor(source) {
    if (!animationEditorPanel || !source) return;
    const animation = normalizeAnimationSettings(source);
    refreshShapeChoiceIcons(source);
    animationEditorPanel.hidden = false;
    if (shapeEditorControls) shapeEditorControls.hidden = !isShapeObject(source);
    shapeChoiceButtons.forEach(button => {
      button.classList.toggle('is-active', isShapeObject(source) && button.dataset.shapeChoice === shapeType(source));
    });
    transitionIdInput.value = animation.transitionId;
    fragmentEnabledInput.checked = animation.fragmentEnabled;
    fragmentStyleSelect.value = animation.fragmentStyle;
    fragmentIndexInput.value = animation.fragmentIndex === null ? '' : String(animation.fragmentIndex);
    fragmentStyleSelect.disabled = !animation.fragmentEnabled;
    fragmentIndexInput.disabled = !animation.fragmentEnabled;
    updateLayerControlsState();
  }

  function hideAnimationEditor() {
    refreshShapeChoiceIcons();
    if (animationEditorPanel) animationEditorPanel.hidden = true;
    layerButtonList().forEach(button => { button.disabled = true; });
  }

  function aceModeForLanguage(language) {
    return {
      c: 'c_cpp',
      cpp: 'c_cpp',
      java: 'java',
      javascript: 'javascript',
      python: 'python',
      plaintext: 'text'
    }[language] || 'text';
  }

  function ensureAceCodeEditor() {
    if (aceCodeEditor || !codeAceEditorEl || !window.ace?.edit) return aceCodeEditor;
    codeAceEditorEl.textContent = '';
    aceCodeEditor = window.ace.edit(codeAceEditorEl);
    aceCodeEditor.setTheme('ace/theme/monokai');
    aceCodeEditor.session.setUseWorker(false);
    aceCodeEditor.setOptions({
      fontSize: '15px',
      showPrintMargin: false,
      wrap: false,
      useSoftTabs: true,
      tabSize: 2
    });
    return aceCodeEditor;
  }

  function openCodeEditorModal() {
    const found = getWidget(selectedWidgetId);
    if (!found.widget || found.widget.type !== 'code' || !codeEditorModal) return;
    editingCodeWidgetId = selectedWidgetId;
    codeEditorModal.hidden = false;
    if (codeEditorModalStatus) codeEditorModalStatus.textContent = `Editing code widget ${found.widget.id}`;
    const editor = ensureAceCodeEditor();
    if (!editor) {
      if (codeAceEditorEl) codeAceEditorEl.textContent = 'ACE editor is not loaded. Try again.';
      return;
    }
    editor.session.setMode(`ace/mode/${aceModeForLanguage(found.widget.language)}`);
    editor.setValue(found.widget.content || '', -1);
    requestAnimationFrame(() => {
      editor.resize();
      editor.focus();
    });
  }

  function closeCodeEditorModal() {
    if (codeEditorModal) codeEditorModal.hidden = true;
    editingCodeWidgetId = null;
  }

  function saveCodeEditorModal() {
    if (!editingCodeWidgetId || !aceCodeEditor) {
      closeCodeEditorModal();
      return;
    }
    const found = getWidget(editingCodeWidgetId);
    if (!found.widget || found.widget.type !== 'code') {
      closeCodeEditorModal();
      return;
    }
    selectedWidgetId = editingCodeWidgetId;
    updateSelectedWidget({ content: aceCodeEditor.getValue() });
    showWidgetEditor(editingCodeWidgetId);
    closeCodeEditorModal();
  }

  function layerButtonList() {
    return [layerToTopBtn, layerUpBtn, layerDownBtn, layerToBottomBtn].filter(Boolean);
  }

  function syncWidgetLayerStyles(slide) {
    const layer = slide && document.querySelector(`.widget-layer[data-slide-id="${slide.id}"]`);
    if (!layer) return;
    normalizeWidgets(slide.widgets).forEach(widget => {
      const el = layer.querySelector(`.slide-widget[data-widget-id="${widget.id}"]`);
      if (el) {
        el.style.zIndex = String(Math.round(Number(widget.layerIndex) || WIDGET_LAYER_ABOVE_BASE));
        layer.appendChild(el);
      }
    });
  }

  function syncUnifiedLayerStyles(slide, canvas = currentFabricCanvas()) {
    if (!slide) return;
    const entries = unifiedLayerEntries(slide, canvas);
    const host = document.querySelector(`.fabric-host[data-slide-id="${slide.id}"]`);
    let fabricZ = null;
    entries.forEach(entry => {
      const z = Number(entry.layerIndex) || STACK_LAYER_BASE;
      if (entry.kind === 'widget') {
        const el = document.querySelector(`.slide-widget[data-widget-id="${entry.id}"]`);
        if (el) el.style.zIndex = String(z);
      } else if (entry.kind === 'fabric') {
        fabricZ = Math.max(fabricZ ?? z, z);
      }
    });
    if (host) host.style.zIndex = String(fabricZ ?? 0);
    canvas?.requestRenderAll?.();
  }

  function unifiedLayerEntries(slide, canvas = currentFabricCanvas()) {
    if (!slide) return [];
    const widgets = normalizeWidgets(slide.widgets);
    const entries = widgets.map((widget, index) => ({
      kind: 'widget',
      id: widget.id,
      widget,
      originalIndex: index,
      layerIndex: Number.isFinite(Number(widget.layerIndex)) ? Number(widget.layerIndex) : WIDGET_LAYER_ABOVE_BASE + index
    }));
    const fabricObjects = canvas?.getObjects?.() || normalizeCanvasJson(slide.canvas).objects || [];
    fabricObjects.forEach((object, index) => {
      if (!object.fragmentProxyId) {
        if (object.set) object.set({ fragmentProxyId: randomId() });
        else object.fragmentProxyId = randomId();
      }
      entries.push({
        kind: 'fabric',
        id: object.fragmentProxyId,
        object: object.set ? object : null,
        savedObject: object.set ? null : object,
        originalIndex: index,
        layerIndex: Number.isFinite(Number(object.layerIndex)) ? Number(object.layerIndex) : FABRIC_LAYER_INDEX + index
      });
    });
    return entries.sort((a, b) => (a.layerIndex - b.layerIndex) || (a.originalIndex || 0) - (b.originalIndex || 0));
  }

  function nextUnifiedLayerIndex(slide, canvas = currentFabricCanvas()) {
    const highest = unifiedLayerEntries(slide, canvas).reduce(
      (value, entry) => Math.max(value, Number(entry.layerIndex) || 0),
      STACK_LAYER_BASE - STACK_LAYER_STEP
    );
    return highest + STACK_LAYER_STEP;
  }

  function applyUnifiedLayerEntries(slide, canvas, entries) {
    entries.forEach(entry => {
      if (entry.kind === 'widget') {
        entry.widget.layerIndex = entry.layerIndex;
      } else if (entry.kind === 'fabric') {
        entry.object.set?.({ layerIndex: entry.layerIndex });
      }
    });
    slide.widgets = entries.filter(entry => entry.kind === 'widget').map(entry => entry.widget);
    syncWidgetLayerStyles(slide);
    syncUnifiedLayerStyles(slide, canvas);
    if (canvas) {
      entries.filter(entry => entry.kind === 'fabric').forEach((entry, index) => {
        if (typeof canvas.moveTo === 'function') canvas.moveTo(entry.object, index);
        else {
          canvas.remove(entry.object);
          canvas.insertAt(entry.object, index, false);
        }
      });
      canvas.requestRenderAll();
    }
  }

  function selectedLayerPosition() {
    const canvas = currentFabricCanvas();
    if (selectedWidgetId) {
      const found = getWidget(selectedWidgetId);
      if (!found.slide || !found.widget) return null;
      const entries = unifiedLayerEntries(found.slide, canvas);
      const index = entries.findIndex(entry => entry.kind === 'widget' && entry.id === selectedWidgetId);
      return index >= 0 ? { index, count: entries.length } : null;
    }
    const slide = getSlide();
    const target = selectedFabricAnimationTarget();
    if (!slide || !target.canvas || !target.object) return null;
    const entries = unifiedLayerEntries(slide, target.canvas);
    const index = entries.findIndex(entry => entry.kind === 'fabric' && entry.object === target.object);
    return index >= 0 ? { index, count: entries.length } : null;
  }

  function updateLayerControlsState() {
    const position = selectedLayerPosition();
    const hasMovableSelection = !!position && position.count > 1;
    layerButtonList().forEach(button => { button.disabled = !hasMovableSelection; });
    if (!hasMovableSelection) return;
    const atBottom = position.index <= 0;
    const atTop = position.index >= position.count - 1;
    if (layerToTopBtn) layerToTopBtn.disabled = atTop;
    if (layerUpBtn) layerUpBtn.disabled = atTop;
    if (layerDownBtn) layerDownBtn.disabled = atBottom;
    if (layerToBottomBtn) layerToBottomBtn.disabled = atBottom;
  }

  function selectedFabricAnimationTarget() {
    const canvas = currentFabricCanvas();
    const object = canvas && canvas.getActiveObject();
    return object && object.type !== 'activeSelection' ? { canvas, object } : {};
  }

  function moveLayerEntry(items, fromIndex, toIndex, action) {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= items.length || toIndex >= items.length) return false;
    const entry = items[fromIndex];
    const target = items[toIndex];
    if (action === 'top') {
      entry.layerIndex = Math.max(...items.map(item => Number(item.layerIndex) || 0)) + STACK_LAYER_STEP;
    } else if (action === 'bottom') {
      entry.layerIndex = Math.min(...items.map(item => Number(item.layerIndex) || 0)) - STACK_LAYER_STEP;
    } else {
      const value = entry.layerIndex;
      if (value === target.layerIndex) {
        entry.layerIndex = Number(target.layerIndex) + (action === 'up' ? 1 : -1);
      } else {
        entry.layerIndex = target.layerIndex;
        target.layerIndex = value;
      }
    }
    const [item] = items.splice(fromIndex, 1);
    items.splice(toIndex, 0, item);
    return true;
  }

  function targetLayerIndex(action, index, count) {
    if (action === 'top') return count - 1;
    if (action === 'up') return Math.min(count - 1, index + 1);
    if (action === 'down') return Math.max(0, index - 1);
    if (action === 'bottom') return 0;
    return index;
  }

  function reorderWidgetLayer(action) {
    if (!selectedWidgetId) return false;
    const found = getWidget(selectedWidgetId);
    if (!found.slide || !found.widget) return false;
    const canvas = currentFabricCanvas();
    const entries = unifiedLayerEntries(found.slide, canvas);
    const index = entries.findIndex(entry => entry.kind === 'widget' && entry.id === selectedWidgetId);
    const nextIndex = targetLayerIndex(action, index, entries.length);
    if (!moveLayerEntry(entries, index, nextIndex, action)) return false;
    applyUnifiedLayerEntries(found.slide, canvas, entries);
    if (canvas) found.slide.canvas = serializeFabricCanvas(canvas);
    syncSlideAutoAnimate(found.slide);
    saveDeck();
    const layer = document.querySelector(`.widget-layer[data-slide-id="${found.slide.id}"]`);
    if (layer) {
      normalizeWidgets(found.slide.widgets).forEach(widget => {
        const el = layer.querySelector(`.slide-widget[data-widget-id="${widget.id}"]`);
        if (el) {
          el.style.zIndex = String(Math.round(Number(widget.layerIndex) || WIDGET_LAYER_ABOVE_BASE));
          layer.appendChild(el);
        }
      });
    }
    selectWidget(selectedWidgetId);
    updateLayerControlsState();
    return true;
  }

  function reorderFabricLayer(action) {
    const target = selectedFabricAnimationTarget();
    if (!target.canvas || !target.object) return false;
    const slide = getSlide();
    if (!slide) return false;
    const entries = unifiedLayerEntries(slide, target.canvas);
    const index = entries.findIndex(entry => entry.kind === 'fabric' && entry.object === target.object);
    const nextIndex = targetLayerIndex(action, index, entries.length);
    if (!moveLayerEntry(entries, index, nextIndex, action)) return false;
    applyUnifiedLayerEntries(slide, target.canvas, entries);
    target.canvas.setActiveObject(target.object);
    target.canvas.requestRenderAll();
    syncCurrentSlideCanvas();
    updateObjectToolbar(target.object, target.canvas);
    updateLayerControlsState();
    return true;
  }

  function reorderSelectedLayer(action) {
    const moved = selectedWidgetId ? reorderWidgetLayer(action) : reorderFabricLayer(action);
    if (moved) syncRevealPreservingPosition();
  }

  function updateSelectedAnimation(patch) {
    if (selectedWidgetId) {
      updateSelectedWidget(patch);
      syncRevealPreservingPosition();
      showAnimationEditor(getWidget(selectedWidgetId).widget);
      return;
    }
    const target = selectedFabricAnimationTarget();
    if (!target.canvas || !target.object) return;
    target.object.set(patch);
    configureObject(target.object);
    target.canvas.requestRenderAll();
    syncCurrentSlideCanvas();
    showAnimationEditor(target.object);
  }

  function updateSelectedWidget(patch, { history = true, persist = true } = {}) {
    if (!selectedWidgetId) return;
    const found = getWidget(selectedWidgetId);
    if (!found.widget) return;
    const renderedWidget = persist ? Object.assign(found.widget, patch) : { ...found.widget, ...patch };
    if (persist) saveDeck({ history });
    const el = document.querySelector(`.slide-widget[data-widget-id="${selectedWidgetId}"]`);
    if (el) {
      el.style.left = `${renderedWidget.x}px`;
      el.style.top = `${renderedWidget.y}px`;
      el.style.width = `${renderedWidget.w}px`;
      el.style.height = `${renderedWidget.h}px`;
      el.style.fontSize = `${renderedWidget.fontSize}px`;
      el.style.zIndex = String(Math.round(Number(renderedWidget.layerIndex) || WIDGET_LAYER_ABOVE_BASE));
      el.dataset.manualSize = renderedWidget.manualSize ? 'true' : 'false';
      applyAnimationAttributes(el, renderedWidget);
      if (renderedWidget.type !== 'code') {
        updateWidgetContentElement(el, renderedWidget);
      }
      selectedWidgetKeys.add(renderedWidget.id);
      el.classList.add('is-selected');
      if (persist) syncSlideAutoAnimate(found.slide);
      refreshWidgetElement(el, renderedWidget);
      updateGroupSelectionOverlay();
    }
  }

  function updateWidgetContentElement(el, widget) {
    if (widget.type === 'code') {
      let code = el.querySelector('code');
      if (!code) {
        paintWidgetElement(el, widget);
        return;
      }
      code.removeAttribute('data-highlighted');
      code.className = `language-${widget.language || 'cpp'}`;
      code.textContent = widget.content || defaultCode();
      applyCodeFocusLines(code, widget.focusLines, widget.showLineNumbers);
    } else if (isCellGridWidget(widget)) {
      let content = el.querySelector('.structure-content');
      if (!content) {
        paintWidgetElement(el, widget);
        return;
      }
      window.AlgoStructureRenderer?.render(content, widget);
    } else if (widget.type === 'video') {
      paintVideoWidgetIfChanged(el, widget);
    } else if (isUnsupportedWidget(widget)) {
      paintWidgetElement(el, widget);
      return;
    } else {
      let content = el.querySelector('.latex-content');
      if (!content) {
        paintWidgetElement(el, widget);
        return;
      }
      const latexSource = normalizeLatexSource(widget.content || String.raw`\(\sum_{i=1}^{n} i = \frac{n(n+1)}{2}\)`);
      content.dataset.latexSource = latexSource;
      content.textContent = latexSource;
    }
    positionWidgetContent(el, widget);
  }

  function deleteSelectedWidget({ history = true } = {}) {
    const widgetIds = selectedWidgetIdsInCurrentSlide();
    if (!widgetIds.length) return false;
    const slide = getSlide();
    if (!slide) return false;
    const idSet = new Set(widgetIds);
    slide.widgets = normalizeWidgets(slide.widgets).filter(widget => !idSet.has(widget.id));
    document.querySelectorAll(`.widget-layer[data-slide-id="${slide.id}"] .slide-widget`).forEach(el => {
      if (idSet.has(el.dataset.widgetId)) el.remove();
    });
    selectedWidgetId = null;
    showDefaultPanel();
    saveDeck({ history });
    updateAlignmentToolbar();
    return true;
  }

  function slidePointFromEvent(event) {
    const slide = getSlide();
    const host = slide && document.querySelector(`.fabric-host[data-slide-id="${slide.id}"]`);
    if (!host) return { x: SLIDE_W / 2, y: SLIDE_H / 2 };
    const rect = host.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) / rect.width) * SLIDE_W,
      y: ((event.clientY - rect.top) / rect.height) * SLIDE_H
    };
  }

  function clampSlideViewportZoom(value) {
    return Math.max(SLIDE_ZOOM_MIN, Math.min(SLIDE_ZOOM_MAX, Number(value) || 1));
  }

  // -----------------------------------------------------------------------------
  // 編輯模式、縮放與主介面綁定
  // 縮放只改編輯視窗比例，Reveal 頁面座標仍維持 1280×720；所有 chrome 事件由 bindChrome 一次註冊。
  // -----------------------------------------------------------------------------
  // 單頁與排序總覽各自保留檢視比例；不修改 deck 或物件座標。
  function refreshSlideZoomControls(value) {
    if (slideZoomValue) slideZoomValue.value = `${Math.round(value * 100)}%`;
    if (slideZoomOutBtn) slideZoomOutBtn.disabled = value <= SLIDE_ZOOM_MIN;
    if (slideZoomInBtn) slideZoomInBtn.disabled = value >= SLIDE_ZOOM_MAX;
    if (slideZoomResetBtn) slideZoomResetBtn.disabled = Math.abs(value - 1) < 0.001
      && (customOverviewOpen || (Math.abs(slideViewportPan.x) < 0.001 && Math.abs(slideViewportPan.y) < 0.001));
  }

  function setOverviewViewportZoom(value) {
    const selected = customOverviewBoard?.querySelector('.custom-overview-thumb.is-selected');
    const before = selected?.getBoundingClientRect();
    overviewViewportZoom = Math.round(clampSlideViewportZoom(value) * 100) / 100;
    const style = document.documentElement.style;
    style.setProperty('--overview-thumb-w', `${360 * overviewViewportZoom}px`);
    style.setProperty('--overview-thumb-h', `${202.5 * overviewViewportZoom}px`);
    style.setProperty('--overview-thumb-scale', String(0.28125 * overviewViewportZoom));
    style.setProperty('--overview-column-gap', `${44 * overviewViewportZoom}px`);
    style.setProperty('--overview-row-gap', `${34 * overviewViewportZoom}px`);
    document.body.dataset.overviewZoom = String(overviewViewportZoom);
    refreshSlideZoomControls(overviewViewportZoom);
    // 縮放後保持所選縮圖的螢幕位置，避免總覽突然跳到另一端。
    const after = selected?.getBoundingClientRect();
    if (before && after && customOverviewViewport) {
      customOverviewViewport.scrollLeft += after.x + after.width / 2 - before.x - before.width / 2;
      customOverviewViewport.scrollTop += after.y + after.height / 2 - before.y - before.height / 2;
    }
  }

  let slideViewportPan = { x: 0, y: 0 };
  let slideViewportMouse = null;
  let slideViewportDrag = null;
  let slideViewportSpace = false;

  function currentSlideViewportFrame() {
    return reveal?.getCurrentSlide()?.querySelector('.asm-slide-frame-content');
  }

  function applySlideViewportPan() {
    // A view at or below its normal size always belongs at the page center.
    if (slideViewportZoom <= 1) slideViewportPan = { x: 0, y: 0 };
    const style = document.documentElement.style;
    style.setProperty('--slide-pan-x', `${slideViewportPan.x}px`);
    style.setProperty('--slide-pan-y', `${slideViewportPan.y}px`);
    if (!customOverviewOpen) refreshSlideZoomControls(slideViewportZoom);
    scheduleFabricResolution();
  }

  function slideViewportParentScale(frame) {
    return frame.closest('section.asm-slide').getBoundingClientRect().width / SLIDE_W || 1;
  }

  function setSlideViewportZoom(value, anchor = slideViewportMouse) {
    if (customOverviewOpen) {
      setOverviewViewportZoom(value);
      return;
    }
    const frame = currentSlideViewportFrame();
    const before = frame?.getBoundingClientRect();
    const viewport = document.querySelector('body > .reveal')?.getBoundingClientRect();
    const point = anchor || (viewport && { x: viewport.left + viewport.width / 2, y: viewport.top + viewport.height / 2 });
    const previousZoom = slideViewportZoom;
    slideViewportZoom = Math.round(clampSlideViewportZoom(value) * 100) / 100;
    document.documentElement.style.setProperty('--slide-user-zoom', String(slideViewportZoom));
    document.documentElement.style.setProperty('--edit-slide-zoom-scale', String(EDIT_SLIDE_BASE_SCALE * slideViewportZoom));
    document.body.dataset.slideZoom = String(slideViewportZoom);
    if (slideViewportZoom <= 1) {
      slideViewportPan = { x: 0, y: 0 };
    } else if (slideViewportZoom < previousZoom && previousZoom > 1) {
      // Reduce the remaining offset with the remaining magnification, so
      // zooming out converges continuously to the centered 100% view even
      // after manually panning or moving the mouse to another anchor.
      const remaining = (slideViewportZoom - 1) / (previousZoom - 1);
      slideViewportPan.x *= remaining;
      slideViewportPan.y *= remaining;
    } else if (before?.width && point) {
      const after = frame.getBoundingClientRect();
      const scale = slideViewportParentScale(frame);
      // Keep the same logical slide point under the cursor. Pan is in slide
      // coordinates, independent of Reveal's responsive outer scale.
      slideViewportPan.x += (point.x - after.left - (point.x - before.left) * after.width / before.width) / scale;
      slideViewportPan.y += (point.y - after.top - (point.y - before.top) * after.height / before.height) / scale;
    }
    applySlideViewportPan();
    refreshSlideZoomControls(slideViewportZoom);
    clearSnapGuides();
    scheduleFabricResolution(true);
    requestAnimationFrame(() => {
      const canvas = currentFabricCanvas();
      if (canvas?.getActiveObject()) updateObjectToolbar(canvas.getActiveObject(), canvas);
      updateAlignmentToolbar();
    });
  }

  function adjustSlideViewportZoom(delta, anchor = slideViewportMouse) {
    setSlideViewportZoom((customOverviewOpen ? overviewViewportZoom : slideViewportZoom) + delta, anchor);
  }

  function resetSlideViewport() {
    setSlideViewportZoom(1, null);
    slideViewportPan = { x: 0, y: 0 };
    applySlideViewportPan();
  }

  function bindSlideViewportPan() {
    const surface = document.querySelector('body > .reveal');
    // Cell right-click belongs to the structure/table menu. Capturing it for
    // viewport panning retargets contextmenu to the surface and loses the cell.
    const cellContextTarget = event => {
      const element = widgetAtEvent(event);
      const widget = element && getWidget(element.dataset.widgetId).widget;
      return widget && isCellGridWidget(widget)
        && (structureCellFromEvent(event, element) || event.target.closest?.('[data-tree-node-id]'));
    };
    const finish = () => {
      if (!slideViewportDrag) return;
      slideViewportDrag = null;
      document.body.classList.remove('slide-viewport-panning');
      const canvas = currentFabricCanvas();
      canvas?.calcOffset();
      if (canvas?.getActiveObject()) updateObjectToolbar(canvas.getActiveObject(), canvas);
      updateAlignmentToolbar();
    };
    window.addEventListener('pointerdown', event => {
      if (customOverviewOpen || !surface?.contains(event.target) || isSlideZoomTypingTarget(event.target)) return;
      if (event.button === 2 && !document.body.classList.contains('asm-edit-mode')) return;
      if (event.button === 2 && cellContextTarget(event)) return;
      if (event.button !== 1 && event.button !== 2 && !(event.button === 0 && slideViewportSpace)) return;
      if (slideViewportZoom <= 1) return;
      const frame = currentSlideViewportFrame();
      if (!frame) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      slideViewportDrag = { id: event.pointerId, x: event.clientX, y: event.clientY,
        pan: { ...slideViewportPan }, scale: slideViewportParentScale(frame) };
      surface.setPointerCapture(event.pointerId);
      document.body.classList.add('slide-viewport-panning');
    }, true);
    window.addEventListener('pointermove', event => {
      if (surface?.contains(event.target)) slideViewportMouse = { x: event.clientX, y: event.clientY };
      if (!slideViewportDrag || event.pointerId !== slideViewportDrag.id) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      slideViewportPan.x = slideViewportDrag.pan.x + (event.clientX - slideViewportDrag.x) / slideViewportDrag.scale;
      slideViewportPan.y = slideViewportDrag.pan.y + (event.clientY - slideViewportDrag.y) / slideViewportDrag.scale;
      applySlideViewportPan();
    }, true);
    for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, event => {
      if (!slideViewportDrag || event.pointerId !== slideViewportDrag.id) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (surface.hasPointerCapture(event.pointerId)) surface.releasePointerCapture(event.pointerId);
      finish();
    }, true);
    window.addEventListener('mousedown', event => {
      if (!slideViewportDrag) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);
    surface?.addEventListener('pointerleave', () => { if (!slideViewportDrag) slideViewportMouse = null; });
    window.addEventListener('contextmenu', event => {
      if (!customOverviewOpen && document.body.classList.contains('asm-edit-mode') && surface?.contains(event.target)) {
        if (cellContextTarget(event)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }, true);
    window.addEventListener('keydown', event => {
      if (event.code !== 'Space' || event.ctrlKey || event.metaKey || event.altKey || customOverviewOpen
        || isSlideZoomTypingTarget(event.target) || event.target.closest?.('button, a, dialog, [role="button"]')) return;
      slideViewportSpace = true;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);
    window.addEventListener('keyup', event => { if (event.code === 'Space') slideViewportSpace = false; }, true);
    window.addEventListener('blur', () => { slideViewportSpace = false; finish(); });
  }

  function isSlideZoomTypingTarget(target) {
    return !!target?.closest?.('input, textarea, select, [contenteditable="true"], .ace_text-input');
  }

  function handleSlideZoomWheel(event) {
    if (!(event.ctrlKey || event.metaKey) || !event.deltaY) return;
    const surface = customOverviewOpen ? '#customOverview' : '.reveal';
    if (!event.target.closest?.(surface)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const direction = event.deltaY < 0 ? 1 : -1;
    adjustSlideViewportZoom(direction * SLIDE_ZOOM_STEP, { x: event.clientX, y: event.clientY });
  }

  function handleSlideZoomKeydown(event) {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || isSlideZoomTypingTarget(event.target)) return;
    const key = event.key;
    if (key === '0') {
      event.preventDefault();
      resetSlideViewport();
    } else if (key === '+' || key === '=') {
      event.preventDefault();
      adjustSlideViewportZoom(SLIDE_ZOOM_STEP);
    } else if (key === '-' || key === '_') {
      event.preventDefault();
      adjustSlideViewportZoom(-SLIDE_ZOOM_STEP);
    }
  }

  // Canvas text has no native selection. Reuse Fabric's own SVG export as
  // an invisible, read-only text surface rather than recomputing glyph boxes.
  // This DOM layer never enters canvas serialization, undo or deck storage.
  function syncPresentationTextLayer(canvas) {
    const wrapper = canvas.wrapperEl;
    if (!wrapper) return;
    let layer = wrapper.querySelector('.asm-presentation-text-layer');
    if (document.body.classList.contains('asm-edit-mode')) { layer?.remove(); return; }
    const chunks = [];
    const visit = obj => {
      if (obj.visible === false || obj.opacity === 0) return;
      if (typeof obj.text === 'string' && obj.text) {
        const parent = obj.group?.calcTransformMatrix?.() || [1,0,0,1,0,0];
        const matrix = f().util.multiplyTransformMatrices(canvas.viewportTransform, parent);
        chunks.push(`<g transform="matrix(${matrix.join(' ')})">${obj.toSVG()}</g>`);
      } else obj.getObjects?.().forEach(visit);
    };
    canvas.getObjects().forEach(visit);
    const markup = chunks.join('');
    if (!layer) {
      layer = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      layer.classList.add('asm-presentation-text-layer');
      layer.addEventListener('selectstart', event => event.stopPropagation());
      layer.style.userSelect = 'text';
      layer.setAttribute('aria-label', '投影片文字');
      layer.setAttribute('width', canvas.width); layer.setAttribute('height', canvas.height);
      layer.setAttribute('viewBox', `0 0 ${canvas.width} ${canvas.height}`);
      wrapper.append(layer);
    }
    if (layer.__asmTextMarkup !== markup) {
      layer.innerHTML = markup; layer.__asmTextMarkup = markup;
      layer.querySelectorAll('rect, image, path').forEach(node => { if (!node.closest('defs')) node.remove(); });
    }
  }

  function applyEditMode(enabled) {
    scheduleFabricResolution();
    const host = enabled ? document.getElementById('editorChrome') : document.body;
    if (ttsTransport && ttsTransport.parentElement !== host) host.appendChild(ttsTransport);
    fabricCanvases.forEach(canvas => {
      canvas.selection = enabled;
      canvas.skipTargetFind = !enabled;
      canvas.getObjects().forEach(obj => {
        obj.selectable = enabled;
        obj.evented = enabled;
        obj.hasControls = enabled;
        obj.hasBorders = enabled && !isSegmentObject(obj);
      });
      if (!enabled) canvas.discardActiveObject();
      canvas.requestRenderAll();
    });
    if (!enabled) hideObjectToolbar();
    refreshFabricFragmentVisibility();
  }

  function setEditMode(enabled) {
    hideStructureContextMenu();
    if (!enabled && customOverviewOpen) closeCustomOverview();
    if (enabled && reveal && reveal.isOverview && reveal.isOverview()) reveal.toggleOverview();
    document.body.classList.add('mode-layout-animating');
    if (modeLayoutAnimationTimer) clearTimeout(modeLayoutAnimationTimer);
    document.body.classList.toggle('asm-edit-mode', enabled);
    const modeToggleBtn = document.getElementById('modeToggleBtn');
    const nextMode = enabled ? 'Present' : 'Edit';
    if (modeToggleBtn) {
      modeToggleBtn.title = `切換到 ${nextMode} 模式`;
      modeToggleBtn.setAttribute('aria-label', `切換到 ${nextMode} 模式`);
    }
    applyEditMode(enabled);
    syncAlgorithmFrameVisibility();
    if (!enabled) nextVideoVisit();
    syncVideoPlayback();
    if (!enabled) clearSnapGuides();
    updateAlignmentToolbar();
    if (reveal) setTimeout(() => reveal.layout(), 20);
    modeLayoutAnimationTimer = setTimeout(() => {
      if (reveal) reveal.layout();
      document.body.classList.remove('mode-layout-animating');
      modeLayoutAnimationTimer = null;
    }, 380);
  }

  function clearSelectionWhenClickingOutsideSlide(event) {
    if (!document.body.classList.contains('asm-edit-mode') || isOverviewEditing() || event.button !== 0) return;
    const target = event.target;
    if (!target || !target.closest) return;
    if (target.closest('.asm-slide-frame-content, #controlChrome, #editorChrome, #objectToolbar, #ttsObjectEditorPopover, #alignmentToolbar, #iroPopup, #structureContextMenu, #ttsTransport, #overviewChrome, #customOverview, #algorithmEditorPage, #codeEditorModal, .slide-edge-add')) return;
    const canvas = currentFabricCanvas();
    const hadFabricSelection = !!(canvas && canvas.getActiveObject());
    if (canvas && hadFabricSelection) {
      canvas.discardActiveObject();
      canvas.requestRenderAll();
    }
    if (selectedWidgetIdsInCurrentSlide().length) {
      clearWidgetSelection();
    } else if (hadFabricSelection) {
      hideObjectToolbar();
      showDefaultPanel();
    }
  }

  function bindChrome() {
    document.getElementById('modeToggleBtn').addEventListener('click', () => {
      setEditMode(!document.body.classList.contains('asm-edit-mode'));
    });
    slideZoomOutBtn?.addEventListener('click', () => adjustSlideViewportZoom(-SLIDE_ZOOM_STEP));
    slideZoomInBtn?.addEventListener('click', () => adjustSlideViewportZoom(SLIDE_ZOOM_STEP));
    slideZoomResetBtn?.addEventListener('click', resetSlideViewport);
    bindSlideViewportPan();
    document.addEventListener('wheel', handleSlideZoomWheel, { passive: false, capture: true });
    document.addEventListener('keydown', handleSlideZoomKeydown, true);
    setSlideViewportZoom(1);
    exportDeckBtn?.addEventListener('click', exportDeckJson);
    bindDeckDownloadMenu();
    importDeckBtn?.addEventListener('click', () => importDeckInput?.click());
    importDeckInput?.addEventListener('change', () => importDeckJsonFile(importDeckInput.files && importDeckInput.files[0]));
    shareDeckBtn?.addEventListener('click', sampleId ? openSampleShareDialog : openShareDialog);
    document.getElementById('closeSampleShareDialogBtn')?.addEventListener('click', () => sampleShareDialog?.close());
    copySampleShareUrlBtn?.addEventListener('click', copySampleShareUrl);
    sampleShareDialog?.addEventListener('click', event => {
      if (event.target === sampleShareDialog) sampleShareDialog.close();
    });
    closeShareDialogBtn?.addEventListener('click', closeShareDialog);
    cancelShareDialogBtn?.addEventListener('click', closeShareDialog);
    shareForm?.addEventListener('submit', saveShareSettings);
    shareForm?.querySelectorAll('input[name="shareMode"]').forEach(input => {
      input.addEventListener('change', previewSelectedShareMode);
    });
    alignmentToolbar?.addEventListener('mousedown', event => event.preventDefault());
    alignmentToolbar?.addEventListener('click', event => {
      const button = event.target.closest('[data-align-action]');
      if (button && !button.disabled) alignSelectedObjects(button.dataset.alignAction);
    });
    ttsPanelToggleBtn?.addEventListener('click', () => {
      setTtsPanelExpanded(ttsTransport?.dataset.expanded !== 'true');
      scheduleTtsPrefetch();
      updateTtsPregenProgress();
    });
    ttsPanelCloseBtn?.addEventListener('click', () => setTtsPanelExpanded(false));
    ttsObjectBtn?.addEventListener('click', openSelectedTextTts);
    ttsObjectEditorCloseBtn?.addEventListener('click', closeTtsObjectEditor);
    ttsObjectMuteBtn?.addEventListener('click', () => {
      if (!expandedTtsObjectKey) return;
      const entry = ttsNarrationEntries(getSlide(), { includeMuted: true })
        .find(item => item.key === expandedTtsObjectKey);
      if (entry) setTtsEntryMuted(expandedTtsObjectKey, entry.source.ttsMuted !== true);
    });
    ttsObjectResetBtn?.addEventListener('click', () => {
      if (!expandedTtsObjectKey) return;
      setTtsEntryScript(expandedTtsObjectKey, '', 'auto');
      syncTtsObjectEditor();
      renderTtsObjectOrder();
    });
    ttsObjectScriptInput?.addEventListener('input', () => {
      if (!expandedTtsObjectKey) return;
      setTtsEntryScript(expandedTtsObjectKey, ttsObjectScriptInput.value, 'manual');
      if (ttsObjectEditorMode) ttsObjectEditorMode.textContent = '自訂台詞';
      if (ttsObjectResetBtn) ttsObjectResetBtn.disabled = false;
      renderTtsObjectOrder();
    });
    ttsPlayPauseBtn?.addEventListener('click', handleTtsPlayPause);
    initTtsVoiceStatus();
    ttsStopBtn?.addEventListener('click', () => stopTtsPlayback());
    ttsRateInput?.addEventListener('input', () => updateTtsSettingsFromControls());
    ttsRateInput?.addEventListener('change', () => updateTtsSettingsFromControls({ history: true }));
    ttsVolumeInput?.addEventListener('input', () => updateTtsSettingsFromControls());
    ttsVolumeInput?.addEventListener('change', () => updateTtsSettingsFromControls({ history: true }));
    ttsAddCarrierBtn?.addEventListener('click', addTtsCarrier);
    ttsObjectOrderList?.addEventListener('click', event => {
      if (suppressTtsOrderClick) {
        event.preventDefault();
        return;
      }
      const item = event.target.closest('.tts-object-item');
      if (!item) return;
      selectTtsEntry(item.dataset.ttsObjectKey);
      jumpTtsToEntry(item.dataset.ttsObjectKey);
    });
    ttsObjectOrderList?.addEventListener('pointerdown', event => {
      const item = event.target.closest('.tts-object-item');
      if (!item || sharedAccess === 'view' || event.button !== 0) return;
      event.preventDefault();
      const rect = item.getBoundingClientRect();
      item.setPointerCapture?.(event.pointerId);
      ttsPointerSort = {
        pointerId: event.pointerId,
        sourceKey: item.dataset.ttsObjectKey,
        source: item,
        targetKey: null,
        after: false,
        startX: event.clientX,
        startY: event.clientY,
        offsetX: event.clientX - rect.left,
        offsetY: event.clientY - rect.top,
        ghost: null,
        active: false
      };
    });
    ttsObjectOrderList?.addEventListener('pointermove', event => {
      if (!ttsPointerSort || event.pointerId !== ttsPointerSort.pointerId) return;
      if (!ttsPointerSort.active && Math.hypot(
        event.clientX - ttsPointerSort.startX,
        event.clientY - ttsPointerSort.startY
      ) < 4) return;
      event.preventDefault();
      if (!ttsPointerSort.active) {
        ttsPointerSort.active = true;
        const sourceRect = ttsPointerSort.source.getBoundingClientRect();
        const ghost = ttsPointerSort.source.cloneNode(true);
        ghost.classList.remove('is-expanded', 'is-reading', 'is-drop-before', 'is-drop-after');
        ghost.classList.add('tts-object-drag-ghost');
        ghost.style.width = `${sourceRect.width}px`;
        ghost.style.height = `${sourceRect.height}px`;
        document.body.appendChild(ghost);
        ttsPointerSort.ghost = ghost;
      }
      if (ttsPointerSort.ghost) {
        ttsPointerSort.ghost.style.left = `${event.clientX - ttsPointerSort.offsetX}px`;
        ttsPointerSort.ghost.style.top = `${event.clientY - ttsPointerSort.offsetY}px`;
      }
      clearTtsSortIndicators();
      ttsPointerSort.source?.classList.add('is-dragging');
      const target = document.elementFromPoint(event.clientX, event.clientY)?.closest('.tts-object-item');
      if (!target || !ttsObjectOrderList.contains(target) || target.dataset.ttsObjectKey === ttsPointerSort.sourceKey) {
        ttsPointerSort.targetKey = null;
        return;
      }
      const after = event.clientY > target.getBoundingClientRect().top + target.offsetHeight / 2;
      target.classList.add(after ? 'is-drop-after' : 'is-drop-before');
      ttsPointerSort.targetKey = target.dataset.ttsObjectKey;
      ttsPointerSort.after = after;
    });
    const finishTtsPointerSort = event => {
      if (!ttsPointerSort || event.pointerId !== ttsPointerSort.pointerId) return;
      const completed = ttsPointerSort;
      ttsPointerSort = null;
      completed.ghost?.remove();
      clearTtsSortIndicators();
      if (completed.active && completed.targetKey) {
        reorderTtsObject(completed.sourceKey, completed.targetKey, completed.after);
      }
      if (completed.active) {
        suppressTtsOrderClick = true;
        setTimeout(() => {
          suppressTtsOrderClick = false;
        }, 0);
      }
    };
    ttsObjectOrderList?.addEventListener('pointerup', finishTtsPointerSort);
    ttsObjectOrderList?.addEventListener('pointercancel', finishTtsPointerSort);
    copyViewShareUrlBtn?.addEventListener('click', () => copyShareUrl(viewShareUrl, copyViewShareUrlBtn));
    copyEditShareUrlBtn?.addEventListener('click', () => copyShareUrl(editShareUrl, copyEditShareUrlBtn));
    shareDialog?.addEventListener('click', event => {
      if (event.target === shareDialog) closeShareDialog();
    });
    document.getElementById('addSlideBtn').addEventListener('click', addSlideNearCurrent);
    document.getElementById('overviewAddSlideBtn')?.addEventListener('click', addSlideNearCurrent);
    document.getElementById('overviewAddAlgorithmSlideBtn')?.addEventListener('click', addAlgorithmSlideNearCurrent);
    overviewDeleteSlideBtn?.addEventListener('click', deleteOverviewSelectedSlide);
    algorithmEditSlideBtn?.addEventListener('click', () => {
      const slide = getSlide();
      if (slide?.kind === 'algorithm-animation') openAlgorithmEditor(slide.id);
    });
    bindAlgorithmSidebar();
    document.getElementById('algorithmEditorBackBtn')?.addEventListener('click', () => closeAlgorithmEditor());
    window.addEventListener('message', handleAlgorithmEmbedMessage);
    document.addEventListener('mousedown', clearSelectionWhenClickingOutsideSlide, true);
    slidesRoot.addEventListener('contextmenu', openStructureContextMenu);
    structureContextMenu?.addEventListener('click', handleStructureContextAction);
    document.addEventListener('mousedown', event => {
      if (!event.target.closest?.('#structureContextMenu')) hideStructureContextMenu();
    });
    let switchedCellClickUntil = 0;
    document.addEventListener('pointerdown', event => {
      if (event.button !== 0 || event.target.closest?.('.structure-inline-value-input, .table-text-editor, .table-text-input')) return;
      const widgetEl = widgetAtEvent(event);
      const cell = widgetEl && structureCellFromEvent(event, widgetEl);
      const details = cell && structureCellContext(widgetEl, cell);
      const differentCell = details && selectedStructureCell && (selectedStructureCell.widgetId !== details.widget.id
        || selectedStructureCell.key !== details.key);
      if (differentCell && ((!event.ctrlKey && !event.metaKey && !event.shiftKey)
        || (activeStructureInlineEditor && selectedStructureCell.widgetId === details.widget.id))) {
        // Commit can replace the entire SVG. Remember the destination by key,
        // then resolve its new element rather than using the detached event target.
        const widgetId = details.widget.id, key = details.key;
        closeStructureInlineEditor(true);
        const currentWidget = document.querySelector(`.structure-widget[data-widget-id="${CSS.escape(widgetId)}"]`);
        const currentCell = structureCellForKey(currentWidget, key);
        if (currentCell) {
          selectWidget(widgetId);
          selectStructureCell(currentWidget, currentCell, event);
          openStructureStyleToolbar(widgetId);
          if (structureCellClickTimer) clearTimeout(structureCellClickTimer);
          structureCellClickTimer = null;
          switchedCellClickUntil = performance.now() + 250;
          event.preventDefault(); event.stopImmediatePropagation();
        }
        return;
      }
      if (!activeStructureInlineEditor) return;
      const keepsCellSelection = event.target.closest?.('[data-structure-item-index], #structureContextMenu');
      closeStructureInlineEditor(true);
      if (!keepsCellSelection) clearStructureCellSelection({ closeEditor: false });
    }, true);
    document.addEventListener('click', event => {
      if (performance.now() < switchedCellClickUntil) {
        switchedCellClickUntil = 0;
        event.preventDefault(); event.stopImmediatePropagation();
      }
    }, true);
    document.addEventListener('mousedown', event => {
      if (iroPopup.hidden) return;
      const target = event.target;
      if (target.closest?.('#iroPopup, #textColorBtn, #bgColorBtn, #shapeStrokeBtn, #shapeColorBtn, .structure-color-button')) return;
      if (structureStylePickerHoverMode) closeStructureStyleHoverPicker();
      else {
        restoreColorSwatchPreview();
        iroPopup.hidden = true;
        commitPendingColorHistory();
      }
    });
    ['mousedown', 'pointerdown', 'click'].forEach(type => {
      iroPopup.addEventListener(type, event => event.stopPropagation());
    });
    iroPopup.addEventListener('pointerenter', cancelStructureStylePickerClose);
    iroPopup.addEventListener('pointerleave', () => scheduleStructureStylePickerClose(0));
    iroPopup.addEventListener('pointerdown', () => {
      if (!structureStylePickerHoverMode) return;
      structureStylePickerPointerActive = true;
      cancelStructureStylePickerClose();
    });
    document.addEventListener('pointerup', event => {
      if (!structureStylePickerPointerActive) return;
      structureStylePickerPointerActive = false;
      const target = document.elementFromPoint(event.clientX, event.clientY);
      if (!iroPopup.contains(target) && !activeStructureStylePickerButton()?.contains(target)) {
        scheduleStructureStylePickerClose(80);
      }
    });
    slidesRoot.addEventListener('click', event => {
      if (handleSlideEdgeAddClick(event)) return;
    });

    shapeMenuBtn.addEventListener('click', event => {
      event.stopPropagation();
      shapeMenu.hidden = !shapeMenu.hidden;
      if (structureMenu) structureMenu.hidden = true;
    });
    structureMenuBtn?.addEventListener('click', event => {
      event.stopPropagation();
      if (structureMenu) structureMenu.hidden = !structureMenu.hidden;
      shapeMenu.hidden = true;
    });

    document.addEventListener('click', event => {
      if (!event.target.closest('.shape-tool')) shapeMenu.hidden = true;
      if (!event.target.closest('.structure-tool') && structureMenu) structureMenu.hidden = true;
    });

    document.querySelectorAll('[data-tool]').forEach(item => {
      item.addEventListener('dragstart', event => {
        const tool = toolValueForElement(item);
        event.dataTransfer.setData('application/x-asm-tool', tool);
        event.dataTransfer.effectAllowed = 'copy';
      });
      item.addEventListener('click', () => {
        exitWidgetEditorIfNeeded();
        const tool = toolValueForElement(item);
        pendingTool = null;
        updateArmedTool();
        shapeMenu.hidden = true;
        if (structureMenu) structureMenu.hidden = true;
        addObject(tool, { x: SLIDE_W / 2, y: SLIDE_H / 2 });
      });
    });


    document.getElementById('exitLatexEditorBtn').addEventListener('click', clearWidgetSelection);
    document.getElementById('exitCodeEditorBtn').addEventListener('click', clearWidgetSelection);
    exitStructureEditorBtn?.addEventListener('click', clearWidgetSelection);
    exitTableEditorBtn?.addEventListener('click', clearWidgetSelection);
    latexEditorInput.addEventListener('input', () => updateSelectedWidget({ content: latexEditorInput.value }));
    structureModeSelect?.addEventListener('change', () => {
      const found = getWidget(selectedWidgetId);
      const structureMode = structureModeSelect.value;
      const patch = { structureMode };
      const previousMode = found.widget?.structureMode || 'normal';
      const previousDefaultName = defaultStructureName(previousMode);
      const currentName = typeof found.widget?.structureName === 'string'
        ? found.widget.structureName
        : previousDefaultName;
      if (currentName === previousDefaultName) {
        patch.structureName = defaultStructureName(structureMode);
        if (structureNameInput) structureNameInput.value = patch.structureName;
      }
      if (structureMode === 'binary_tree') {
        patch.treeData = normalizeTreeData(found.widget?.treeData, found.widget?.content || '');
      }
      if (structureMode === 'segment_tree') {
        const values = linearStructureValues(found.widget?.content);
        patch.segmentDomainLength = Math.max(1, values.length);
        patch.content = normalizeSegmentValues(values, patch.segmentDomainLength).join(', ');
      }
      updateSelectedStructure(patch);
      syncStructureEditorVisibility({ structureMode });
    });
    structureTreeLayoutSelect?.addEventListener('change', () => updateSelectedStructure({ treeLayout: structureTreeLayoutSelect.value }));
    structureTreeDirectionSelect?.addEventListener('change', () => updateSelectedStructure({
      treeHorizontal: structureTreeDirectionSelect.value === 'horizontal'
    }));
    structureIndexModeSelect?.addEventListener('change', () => updateSelectedStructure({ indexMode: Number(structureIndexModeSelect.value) }));
    structureIndexBaseSelect?.addEventListener('change', () => updateSelectedStructure({ indexBase: Number(structureIndexBaseSelect.value) }));
    structureLengthInput?.addEventListener('input', scheduleStructureLengthCommit);
    structureLengthInput?.addEventListener('change', () => commitStructureLength(structureLengthInput.value));
    structureItemsPerRowInput?.addEventListener('input', () => updateSelectedStructure({ itemsPerRow: Math.max(0, Number(structureItemsPerRowInput.value) || 0) }));
    structureGapInput?.addEventListener('input', () => updateSelectedStructure({ gap: Math.max(0, Number(structureGapInput.value) || 0) }));
    structureCellSizeInput?.addEventListener('input', () => updateSelectedStructure({ cellSize: Math.max(18, Number(structureCellSizeInput.value) || 18) }));
    structureFontSizeInput?.addEventListener('input', () => updateSelectedStructure({ fontSize: Math.max(8, Number(structureFontSizeInput.value) || 8) }));
    structureBaseFillInput?.addEventListener('input', () => updateSelectedStructure({ baseFill: structureBaseFillInput.value }));
    structureBorderColorInput?.addEventListener('input', () => updateSelectedStructure({ borderColor: structureBorderColorInput.value }));
    structureTextColorInput?.addEventListener('input', () => updateSelectedStructure({ textColor: structureTextColorInput.value }));
    structureLineColorInput?.addEventListener('input', () => updateSelectedStructure({ lineColor: structureLineColorInput.value }));
    structureAnnotationTextInput?.addEventListener('input', () => updateSelectedStructure({ annotationText: structureAnnotationTextInput.value }));
    structureFrameBackgroundEnabledInput?.addEventListener('change', () => {
      if (structureFrameBackgroundColorInput) structureFrameBackgroundColorInput.disabled = !structureFrameBackgroundEnabledInput.checked;
      updateSelectedStructure({ frameBackgroundEnabled: structureFrameBackgroundEnabledInput.checked });
    });
    structureNameInput?.addEventListener('input', () => updateSelectedStructure({ structureName: structureNameInput.value }));
    const updateTableDimensions = () => {
      const found = getWidget(selectedWidgetId);
      if (!found.widget || found.widget.type !== 'table') return;
      const tableData = resizeTableData(found.widget, tableRowsInput?.value, tableColumnsInput?.value);
      updateSelectedStructure({ tableData, content: tableContentSummary(tableData) }, { preserveScale: true });
      if (tableRowsInput) tableRowsInput.value = String(tableData.length);
      if (tableColumnsInput) tableColumnsInput.value = String(tableData[0].length);
    };
    tableRowsInput?.addEventListener('change', updateTableDimensions);
    tableColumnsInput?.addEventListener('change', updateTableDimensions);
    tableHeaderRowInput?.addEventListener('change', () => updateSelectedStructure({ tableHeaderRow: tableHeaderRowInput.checked }, { preserveScale: true }));
    tableHeaderColumnInput?.addEventListener('change', () => updateSelectedStructure({ tableHeaderColumn: tableHeaderColumnInput.checked }, { preserveScale: true }));
    structureColorBindings.forEach(binding => {
      bindCurrentColorButton(binding.button, binding.target);
    });
    openCodeEditorBtn?.addEventListener('click', openCodeEditorModal);
    closeCodeEditorModalBtn?.addEventListener('click', closeCodeEditorModal);
    saveCodeEditorModalBtn?.addEventListener('click', saveCodeEditorModal);
    codeEditorModal?.addEventListener('mousedown', event => {
      if (event.target === codeEditorModal) closeCodeEditorModal();
    });
    codeEditorModal?.querySelector('.code-editor-dialog')?.addEventListener('mousedown', event => {
      event.stopPropagation();
    });
    codeLanguageSelect.addEventListener('change', () => {
      updateSelectedWidget({ language: codeLanguageSelect.value });
      if (aceCodeEditor && codeEditorModal && !codeEditorModal.hidden && editingCodeWidgetId === selectedWidgetId) {
        aceCodeEditor.session.setMode(`ace/mode/${aceModeForLanguage(codeLanguageSelect.value)}`);
      }
    });
    latexFontSizeInput.addEventListener('input', () => updateSelectedWidget({ fontSize: Number(latexFontSizeInput.value) || 34 }));
    codeFontSizeInput.addEventListener('input', () => updateSelectedWidget({ fontSize: Number(codeFontSizeInput.value) || 21 }));
    codeFocusLinesInput.addEventListener('input', () => updateSelectedWidget({ focusLines: codeFocusLinesInput.value }));
    codeShowLineNumbersInput.addEventListener('change', () => updateSelectedWidget({ showLineNumbers: codeShowLineNumbersInput.checked }));
    layerToTopBtn?.addEventListener('click', () => reorderSelectedLayer('top'));
    layerUpBtn?.addEventListener('click', () => reorderSelectedLayer('up'));
    layerDownBtn?.addEventListener('click', () => reorderSelectedLayer('down'));
    layerToBottomBtn?.addEventListener('click', () => reorderSelectedLayer('bottom'));
    transitionIdInput.addEventListener('input', () => updateSelectedAnimation({ transitionId: transitionIdInput.value }));
    fragmentEnabledInput.addEventListener('change', () => updateSelectedAnimation({ fragmentEnabled: fragmentEnabledInput.checked }));
    fragmentStyleSelect.addEventListener('change', () => updateSelectedAnimation({ fragmentStyle: fragmentStyleSelect.value }));
    fragmentIndexInput.addEventListener('input', () => updateSelectedAnimation({
      fragmentIndex: fragmentIndexInput.value === '' ? null : Math.max(0, Math.round(Number(fragmentIndexInput.value) || 0))
    }));
    document.querySelectorAll('[data-insert]').forEach(button => {
      button.addEventListener('click', () => insertAtCursor(latexEditorInput, button.dataset.insert));
    });

    objectToolbar.addEventListener('mousedown', event => {
      if (event.target.tagName !== 'INPUT' && event.target.tagName !== 'SELECT') event.preventDefault();
    });

    fontFamilySelect.addEventListener('change', () => {
      const family = fontFamilySelect.value;
      fontFamilySelect.style.fontFamily = `"${family.replaceAll('"', '\\"')}"`;
      const target = getTextTarget();
      applyTextStyle({ fontFamily: family });
      document.fonts?.load?.(`16px "${family.replaceAll('"', '\\"')}"`, '字體 Font').then(() => {
        if (!target.object || !target.canvas?.getObjects().includes(target.object)) return;
        const topLeft = target.object.getPointByOrigin('left', 'top');
        target.object.initDimensions?.();
        fitAutoTextWidth(target.object, target.canvas);
        target.object.setPositionByOrigin(topLeft, 'left', 'top');
        target.object.setCoords?.();
        target.canvas.requestRenderAll();
        syncCurrentSlideCanvas({ history: false });
      }).catch(() => {});
    });
    fontSizeInput.addEventListener('input', () => applyTextStyle({ fontSize: Number(fontSizeInput.value) || 18 }));
    boldBtn.addEventListener('click', () => toggleTextStyle('fontWeight', 'bold', 'normal'));
    italicBtn.addEventListener('click', () => toggleTextStyle('fontStyle', 'italic', 'normal'));
    underlineBtn.addEventListener('click', () => toggleTextStyle('underline', true, false));
    strikeBtn.addEventListener('click', () => toggleTextStyle('linethrough', true, false));
    inlineScriptsBtn?.addEventListener('click', toggleInlineScripts);
    alignCycleBtn.addEventListener('click', cycleTextAlign);
    listStyleBtn.addEventListener('click', cycleTextList);
    bindCurrentColorButton(textColorBtn, 'text');
    bindCurrentColorButton(bgColorBtn, 'background');
    bindCurrentColorButton(shapeStrokeBtn, 'shape-stroke');
    bindCurrentColorButton(shapeColorBtn, 'shape-fill');
    shapeChoiceButtons.forEach(button => {
      button.addEventListener('click', () => replaceSelectedShape(button.dataset.shapeChoice));
    });
    shapeStrokeWidthInput.addEventListener('input', () => {
      applyShapeStyle({ strokeWidth: Number(shapeStrokeWidthInput.value) || 0 }, { history: false });
      scheduleHistorySnapshot();
    });
    shapeCornerRadiusInput.addEventListener('input', () => {
      applyShapeStyle({ cornerRadius: Number(shapeCornerRadiusInput.value) || 0 }, { history: false });
      scheduleHistorySnapshot();
    });
    shapeArrowSizeInput.addEventListener('input', () => {
      applyShapeStyle({ arrowHeadSize: Number(shapeArrowSizeInput.value) || 24 }, { history: false });
      scheduleHistorySnapshot();
    });
    shapeArrowStyleChoices.addEventListener('click', event => {
      const button = event.target.closest('[data-arrow-head-style]');
      if (button) {
        applyShapeStyle({ arrowHeadStyle: button.dataset.arrowHeadStyle });
        rememberShapePreferences({ arrowHeadStyle: button.dataset.arrowHeadStyle });
      }
    });
    shapeLineStyleChoices.addEventListener('click', event => {
      const button = event.target.closest('[data-line-style]');
      const active = currentFabricCanvas()?.getActiveObject();
      if (!button || !isShapeObject(active)) return;
      applyShapeStyle({ strokeDashArray: shapeDashArray(button.dataset.lineStyle, Number(active.strokeWidth) || 1) });
      rememberShapePreferences({ lineStyle: button.dataset.lineStyle });
    });
    refreshShapeChoiceIcons();
    shapeStrokeWidthInput.addEventListener('change', commitPendingColorHistory);
    shapeCornerRadiusInput.addEventListener('change', commitPendingColorHistory);
    shapeArrowSizeInput.addEventListener('change', commitPendingColorHistory);
  }

  function insertAtCursor(input, text) {
    const start = input.selectionStart || 0;
    const end = input.selectionEnd || 0;
    input.value = `${input.value.slice(0, start)}${text}${input.value.slice(end)}`;
    input.focus();
    input.selectionStart = input.selectionEnd = start + text.length;
    updateSelectedWidget({ content: input.value });
  }

  function updateArmedTool() {
    document.querySelectorAll('[data-tool]').forEach(item => {
      const tool = toolValueForElement(item);
      item.classList.toggle('is-armed', tool === pendingTool);
    });
    shapeMenuBtn.classList.toggle('is-armed', ['rect', 'circle', 'triangle', 'line', 'arrow'].includes(pendingTool));
    structureMenuBtn?.classList.toggle('is-armed', String(pendingTool || '').startsWith('structure:'));
  }

  function toolValueForElement(item) {
    if (item.dataset.tool === 'shape') return item.dataset.shape;
    if (item.dataset.tool === 'structure') return `structure:${item.dataset.structureMode || 'normal'}`;
    return item.dataset.tool;
  }

  // One gesture controller for a selection spanning canvas objects and DOM widgets.
  // Snapshots are in slide coordinates; each renderer only adapts the final transform.
  let nativeSelectionControls = null;
  let nativeSelectionMain = null;
  let nativeSelectionSnapshots = [], nativeSelectionChanged = false;
  // 選取框拖曳／縮放時的貼齊目標：排除目前選取的物件本身。
  function nativeSelectionSnapCandidates(canvas) {
    const items = selectedAlignmentItems().items;
    return snapCandidateBounds(canvas,
      new Set(items.filter(item => item.kind === 'fabric').map(item => item.object)),
      new Set(items.filter(item => item.kind === 'widget').map(item => item.widget.id)));
  }
  function syncNativeSelectionControls(canvas, items) {
    if (!canvas) { nativeSelectionControls?.dispose(); nativeSelectionControls=null; nativeSelectionMain=null; return; }
    if (nativeSelectionMain !== canvas) {
      nativeSelectionControls?.dispose(); nativeSelectionMain=canvas;
      nativeSelectionControls = window.ASMFabricSelection.create(canvas, {
        configure: configureSelectionControls,
        items: () => selectedAlignmentItems().items,
        allow: event => !isOverviewEditing() && !isTypingInFabric(canvas)
          && !event.target.closest?.('input,textarea,[contenteditable="true"],.table-text-editor,#editorChrome,#controlChrome,#alignmentToolbar,#structureContextMenu'),
        bodyHit: event => {
          const currentItems = selectedAlignmentItems().items;
          if (currentItems.length===1 && currentItems[0].kind==='widget' && isCellGridWidget(currentItems[0].widget)) return false;
          const widget = widgetAtEvent(event);
          const object = widget ? null : fabricObjectAtPoint(event);
          return selectedAlignmentItems().items.some(item => item.kind==='widget'
            ? item.widget.id===widget?.dataset.widgetId : item.object===object || object===canvas.getActiveObject());
        },
        start: () => {
          nativeSelectionChanged=false;
          const selected=selectedAlignmentItems().items;
          nativeSelectionSnapshots=withAbsoluteFabricSelection(canvas, () => selected.map(item => item.kind==='fabric'
            ? {kind:'fabric', object:item.object, matrix:item.object.calcTransformMatrix().slice()}
            : {kind:'widget', id:item.widget.id, value:clone(item.widget)}));
          clearStructureCellSelection();
        },
        transform: matrix => applyNativeSelectionTransform(canvas, nativeSelectionSnapshots, matrix),
        // 已選取（含 HTML 物件）的拖曳走這套選取框；與一般拖曳相同，貼齊其他物件與投影片邊界。
        snapMove: (active, event) => {
          if (snapBypassRequested(event)) { clearSnapGuides(); return; }
          const result = calculateObjectSnap(active.getBoundingRect(true, true), nativeSelectionSnapCandidates(canvas));
          if (result.dx || result.dy) {
            active.set({ left: active.left + result.dx, top: active.top + result.dy });
            active.setCoords();
          }
          renderSnapGuides(result.guides, canvas);
        },
        // 縮放與一般物件相同：拉動的邊或角貼齊其他物件與投影片邊界，等比縮放時沿導線鎖住。
        snapResize: (event, selectionCanvas) => applyFabricResizeSnap(event, selectionCanvas,
          { candidates: nativeSelectionSnapCandidates(canvas), guideCanvas: canvas }),
        end: () => { clearSnapGuides(); if(nativeSelectionChanged) syncCurrentSlideCanvas(); updateAlignmentToolbar(); }
      }, FABRIC_BLEED);
      canvas.__asmSelectionControls = nativeSelectionControls.canvas;
    }
    nativeSelectionControls.sync(items);
  }
  function applyNativeSelectionTransform(canvas, snapshots, matrix) {
    nativeSelectionChanged=true;
      withAbsoluteFabricSelection(canvas, () => snapshots.forEach(snapshot => {
        if (snapshot.kind === 'fabric') {
          const transform = f().util.qrDecompose(f().util.multiplyTransformMatrices(matrix, snapshot.matrix));
          snapshot.object.set({ angle: transform.angle, scaleX: Math.abs(transform.scaleX), scaleY: Math.abs(transform.scaleY),
            skewX: transform.skewX, skewY: 0, flipX: transform.scaleX < 0, flipY: transform.scaleY < 0 });
          snapshot.object.setPositionByOrigin(new (f().Point)(transform.translateX, transform.translateY), 'center', 'center');
          snapshot.object.setCoords();
          return;
        }
        const widget = getWidget(snapshot.id).widget, original = snapshot.value;
        if (!widget) return;
        const originalMatrix = window.AlgoStructureRenderer.getWidgetGeometry(original).transform;
        const transform = f().util.qrDecompose(f().util.multiplyTransformMatrices(matrix,originalMatrix));
        const sx = Math.abs(transform.scaleX), sy = Math.abs(transform.scaleY);
        if (isCellGridWidget(original)) {
          const geometry = window.AlgoStructureRenderer.getWidgetGeometry(original);
          widget.structureScaleX = geometry.scaleX * sx;
          widget.structureScaleY = geometry.scaleY * sy;
        }
        widget.w = original.w * sx; widget.h = original.h * sy;
        widget.x = transform.translateX-widget.w/2; widget.y = transform.translateY-widget.h/2;
        widget.angle = transform.angle;
        widget.skewX = Math.atan(Math.tan(transform.skewX*Math.PI/180)*sx/Math.max(0.00001,sy))*180/Math.PI;
        if (Math.abs(sx-1)>0.00001 || Math.abs(sy-1)>0.00001) {
          widget.manualSize=true;
          // Code handles resize the viewport; typography is controlled separately.
          if(widget.type==='code') widget.fontSize=original.fontSize;
          if(widget.type==='latex') widget.scale=original.scale*Math.min(sx,sy);
        }
        const el = document.querySelector(`.slide-widget[data-widget-id="${CSS.escape(widget.id)}"]`);
        if (el) {
          el.style.left = `${widget.x}px`; el.style.top = `${widget.y}px`;
          el.style.width = `${widget.w}px`; el.style.height = `${widget.h}px`;
          el.style.fontSize = `${widget.fontSize}px`; el.dataset.manualSize = String(widget.manualSize);
          positionWidgetContent(el, widget);
        }
      }));
    canvas.requestRenderAll();
  }

  function bindSlideDrop() {
    let widgetDrag = null;
    // Run before selection-control and DOM-widget forwarding intercept the event.
    window.addEventListener('dblclick', event => {
      if (!selectObjectInsideGroup(event)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);
    ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'mousedown', 'mousemove', 'mouseup', 'click', 'dblclick', 'contextmenu'].forEach(type => {
      document.addEventListener(type, event => {
        if (!document.body.classList.contains('asm-edit-mode') || isOverviewEditing() || widgetDrag
          || nativeSelectionMain?.__asmNativeSelectionEditing) return;
        const el = event.target.closest?.('.slide-widget');
        if (!el || event.target.closest?.('input,textarea,[contenteditable="true"]') || widgetElementAtPoint(event)) return;
        const canvas = currentFabricCanvas()?.upperCanvasEl;
        if (!canvas) return;
        const EventType = type.startsWith('pointer') ? PointerEvent : MouseEvent;
        canvas.dispatchEvent(new EventType(type, {
          bubbles: true, cancelable: true, clientX: event.clientX, clientY: event.clientY,
          button: event.button, buttons: event.buttons, ctrlKey: event.ctrlKey, metaKey: event.metaKey,
          shiftKey: event.shiftKey, altKey: event.altKey, detail: event.detail,
          pointerId: event.pointerId, pointerType: event.pointerType, isPrimary: event.isPrimary
        }));
        event.preventDefault(); event.stopImmediatePropagation();
      }, true);
    });

    let suppressWidgetClick = false;
    let widgetPointerSelection = null;

    const isCodeScrollbarInteraction = (event, widgetEl) => {
      if (!widgetEl?.classList.contains('code-widget')) return false;
      if (event.target.closest?.('.widget-edge-handle')) return false;
      const pre = event.target.closest?.('.code-widget pre') || widgetEl.querySelector('pre');
      if (!pre) return false;
      const rect = pre.getBoundingClientRect();
      const hitsVertical = pre.scrollHeight > pre.clientHeight && event.clientX >= rect.right - CODE_SCROLLBAR_HIT_GUTTER;
      return hitsVertical;
    };

    const beginWidgetDrag = event => {
      if (event.type==='pointerdown' && nativeSelectionControls?.down(event)) return;
      if (!document.body.classList.contains('asm-edit-mode')) return;
      // Fabric owns caret placement and drag-selection inside the transient
      // table editor. Do not reinterpret that gesture as a widget move.
      if (event.target.closest?.('.table-text-editor, .table-text-input')) return;
      additiveCanvasSelectionGesture = !!(event.shiftKey || event.ctrlKey || event.metaKey);
      const modifierCell = structureCellFromEvent(event, widgetAtEvent(event));
      if (additiveCanvasSelectionGesture && selectedStructureCell && !modifierCell) clearStructureCellSelection();
      let widgetEl = widgetAtEvent(event);
      if (!widgetEl && event.target.closest?.('.upper-canvas, .lower-canvas, .fabric-host')) {
        widgetEl = widgetClaimableThroughCanvas(event);
        if (!widgetEl && fabricObjectAtPoint(event)) return;
      }
      const insideEditorUi = event.target.closest && event.target.closest('#controlChrome, #editorChrome, #objectToolbar, #ttsObjectEditorPopover, #alignmentToolbar, #iroPopup, #structureContextMenu, #ttsTransport, #codeEditorModal, .mode-switch, #overviewChrome');
      if (selectedWidgetId && !widgetEl && !insideEditorUi && event.button === 0) {
        exitWidgetEditorIfNeeded();
      }
      if (!widgetEl || event.button !== 0 || isOverviewEditing() || widgetDrag) return;
      if (isCodeScrollbarInteraction(event, widgetEl)) return;
      if (widgetEl.classList.contains('structure-widget')) {
        if (event.target.closest?.('.structure-inline-value-input')) return;
      }
      widgetPointerSelection = {
        widgetId: widgetEl.dataset.widgetId,
        wasSelected: widgetEl.classList.contains('is-selected')
      };
      if (modifierCell && event.target.closest?.('.upper-canvas, .lower-canvas, .fabric-host')) {
        event.stopPropagation(); event.preventDefault(); event.stopImmediatePropagation?.();
      }
      if (modifierCell && additiveCanvasSelectionGesture) return;
      if (event.shiftKey) return;
      const selectedStructureCellHit = widgetEl.classList.contains('structure-widget')
        && getWidget(widgetEl.dataset.widgetId).widget?.type !== 'table'
        && widgetEl.classList.contains('is-selected')
        && !!structureCellFromEvent(event, widgetEl);
      if (!selectedStructureCellHit) {
        event.stopPropagation();
        event.preventDefault();
        if (event.stopImmediatePropagation) event.stopImmediatePropagation();
      }
      if (!selectedStructureCellHit && event.pointerId != null && widgetEl.setPointerCapture) {
        try {
          widgetEl.setPointerCapture(event.pointerId);
        } catch (err) {
          // Pointer capture is best-effort; document-level listeners still track movement.
        }
      }
      const selectedIds = selectedWidgetIdsInCurrentSlide();
      const preserveGroup = widgetEl.classList.contains('is-selected') && selectedIds.length > 1;
      const modifierSelection = event.ctrlKey || event.metaKey;
      const pendingModifierSelection = modifierSelection && !widgetEl.classList.contains('is-selected');
      if (!preserveGroup && !modifierSelection) selectWidget(widgetEl.dataset.widgetId);
      const found = getWidget(widgetEl.dataset.widgetId);
      if (!found.widget) return;
      if (found.widget.type === 'code') {
        finishCodeAutoAnimation();
        resetCodeWidgetRuntimeStyles(widgetEl, found.widget);
      }
      const dragIds = preserveGroup ? selectedIds : [widgetEl.dataset.widgetId];
      // Resize controls are owned by the native Fabric selection canvas.
      const edge = null;
      const layerRect = widgetEl.closest('.widget-layer').getBoundingClientRect();
      const scaleX = layerRect.width / SLIDE_W;
      const scaleY = layerRect.height / SLIDE_H;
      widgetDrag = {
        widgetId: widgetEl.dataset.widgetId,
        mode: edge ? 'resize' : 'move',
        edge,
        startX: event.clientX,
        startY: event.clientY,
        originalX: found.widget.x,
        originalY: found.widget.y,
        originalW: found.widget.w,
        originalH: found.widget.h,
        originalFontSize: found.widget.fontSize || (found.widget.type === 'code' ? 21 : (isCellGridWidget(found.widget) ? 18 : 34)),
        originalScale: found.widget.scale || 1,
        items: dragIds.map(id => {
          const item = getWidget(id).widget;
          return item ? { id, x: item.x, y: item.y, w: item.w, h: item.h } : null;
        }).filter(Boolean),
        shiftLockAxis: null,
        scaleX,
        scaleY,
        pendingModifierSelection,
        moved: false
      };
      widgetEl.classList.toggle('is-resizing', !!edge);
    };

    const updateWidgetDrag = event => {
      if (!widgetDrag) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.stopImmediatePropagation) event.stopImmediatePropagation();
      const found = getWidget(widgetDrag.widgetId);
      if (!found.widget) return;
      const clientX = Number.isFinite(event.clientX) ? event.clientX : (Number.isFinite(event.pageX) ? event.pageX : widgetDrag.startX);
      const clientY = Number.isFinite(event.clientY) ? event.clientY : (Number.isFinite(event.pageY) ? event.pageY : widgetDrag.startY);
      const dx = (clientX - widgetDrag.startX) / widgetDrag.scaleX;
      const dy = (clientY - widgetDrag.startY) / widgetDrag.scaleY;
      const movedPixels = Math.hypot(clientX - widgetDrag.startX, clientY - widgetDrag.startY);
      if (!widgetDrag.moved && movedPixels <= window.ASMFabricSelection.DRAG_DISTANCE) return;
      widgetDrag.moved = true;
      if (widgetDrag.pendingModifierSelection) {
        selectWidget(widgetDrag.widgetId);
        widgetDrag.pendingModifierSelection = false;
      }
      if (widgetDrag.mode === 'resize') {
        resizeWidgetFromEdge(found.widget, widgetDrag, dx, dy);
        if (snapBypassRequested(event)) clearSnapGuides();
        else applyWidgetResizeSnap(found.widget, widgetDrag);
      } else {
        let moveX = dx;
        let moveY = dy;
        if (event.shiftKey) {
          if (!widgetDrag.shiftLockAxis && Math.abs(dx) + Math.abs(dy) >= 2) {
            widgetDrag.shiftLockAxis = Math.abs(dx) >= Math.abs(dy) ? 'horizontal' : 'vertical';
          }
          if (widgetDrag.shiftLockAxis === 'horizontal') moveY = 0;
          if (widgetDrag.shiftLockAxis === 'vertical') moveX = 0;
        } else {
          widgetDrag.shiftLockAxis = null;
        }
        if (snapBypassRequested(event)) {
          clearSnapGuides();
        } else {
          const originalBounds = snapBounds({
            left: Math.min(...widgetDrag.items.map(item => item.x)),
            top: Math.min(...widgetDrag.items.map(item => item.y)),
            width: Math.max(...widgetDrag.items.map(item => item.x + item.w)) - Math.min(...widgetDrag.items.map(item => item.x)),
            height: Math.max(...widgetDrag.items.map(item => item.y + item.h)) - Math.min(...widgetDrag.items.map(item => item.y))
          });
          const movingBounds = snapBounds({
            left: originalBounds.left + moveX,
            top: originalBounds.top + moveY,
            width: originalBounds.width,
            height: originalBounds.height
          });
          const excludedIds = new Set(widgetDrag.items.map(item => item.id));
          const candidates = snapCandidateBounds(currentFabricCanvas(), new Set(), excludedIds);
          const result = calculateObjectSnap(movingBounds, candidates, {
            allowX: widgetDrag.shiftLockAxis !== 'vertical',
            allowY: widgetDrag.shiftLockAxis !== 'horizontal'
          });
          moveX += result.dx;
          moveY += result.dy;
          renderSnapGuides(result.guides);
        }
        widgetDrag.items.forEach(item => {
          const target = getWidget(item.id).widget;
          if (!target) return;
          target.x = item.x + moveX;
          target.y = item.y + moveY;
        });
      }
      widgetDrag.items.forEach(item => {
        const target = getWidget(item.id).widget;
        const el = document.querySelector(`.slide-widget[data-widget-id="${item.id}"]`);
        if (!target || !el) return;
        el.style.left = `${target.x}px`;
        el.style.top = `${target.y}px`;
        el.style.width = `${target.w}px`;
        el.style.height = `${target.h}px`;
        el.style.fontSize = `${target.fontSize}px`;
        el.dataset.manualSize = target.manualSize ? 'true' : 'false';
        positionWidgetContent(el, target);
        if (widgetDrag.mode === 'resize') void el.offsetHeight;
      });
      updateGroupSelectionOverlay();
    };

    const endWidgetDrag = event => {
      if (!widgetDrag) return;
      if (event) {
        event.preventDefault();
        event.stopPropagation();
        if (event.stopImmediatePropagation) event.stopImmediatePropagation();
      }
      if (widgetDrag.moved) {
        saveDeck();
        suppressWidgetClick = true;
        setTimeout(() => {
          suppressWidgetClick = false;
        }, 250);
      }
      document.querySelector(`.slide-widget[data-widget-id="${widgetDrag.widgetId}"]`)?.classList.remove('is-resizing');
      clearSnapGuides();
      widgetDrag = null;
    };

    slidesRoot.addEventListener('mousedown', event => {
      beginWidgetDrag(event);
    }, true);
    document.addEventListener('mousedown', event => beginWidgetDrag(event), true);

    document.addEventListener('mousemove', event => {
      updateWidgetDrag(event);
    }, true);

    document.addEventListener('mouseup', () => {
      endWidgetDrag();
      additiveCanvasSelectionGesture = false;
    }, true);

    slidesRoot.addEventListener('pointerdown', event => beginWidgetDrag(event), true);
    document.addEventListener('pointerdown', event => beginWidgetDrag(event), true);
    document.addEventListener('pointermove', event => updateWidgetDrag(event), true);
    document.addEventListener('pointerup', event => {
      endWidgetDrag(event);
      additiveCanvasSelectionGesture = false;
    }, true);

    slidesRoot.addEventListener('wheel', event => {
      const pre = event.target.closest?.('.code-widget pre');
      if (!pre) return;
      event.stopPropagation();
    }, { passive: true, capture: true });

    ['dragstart', 'selectstart'].forEach(type => {
      slidesRoot.addEventListener(type, event => {
        if (event.target.closest && event.target.closest('.slide-widget')) {
          event.preventDefault();
          event.stopPropagation();
        }
      }, true);
    });

    function resizeWidgetFromEdge(widget, drag, dx, dy) {
      const minW = 40;
      const minH = 40;
      if (isCellGridWidget(widget)) {
        const ratio = Math.max(0.1, drag.originalW / Math.max(1, drag.originalH));
        const drivesHeight = !drag.edge.includes('left') && !drag.edge.includes('right')
          && (drag.edge.includes('top') || drag.edge.includes('bottom'));
        let nextW;
        let nextH;
        if (drivesHeight) {
          nextH = drag.edge.includes('top') ? drag.originalH - dy : drag.originalH + dy;
          nextH = Math.max(minH, nextH);
          nextW = Math.max(minW, nextH * ratio);
        } else {
          nextW = drag.edge.includes('left') ? drag.originalW - dx : drag.originalW + dx;
          nextW = Math.max(minW, nextW);
          nextH = Math.max(minH, nextW / ratio);
        }

        const maxW = drag.edge.includes('left')
          ? drag.originalX + drag.originalW
          : SLIDE_W - drag.originalX;
        const maxH = drag.edge.includes('top')
          ? drag.originalY + drag.originalH
          : SLIDE_H - drag.originalY;
        const scale = Math.min(1, maxW / nextW, maxH / nextH);
        nextW *= scale;
        nextH *= scale;

        const centerX = drag.originalX + drag.originalW / 2;
        const centerY = drag.originalY + drag.originalH / 2;
        widget.w = nextW;
        widget.h = nextH;
        widget.x = drag.edge.includes('left')
          ? drag.originalX + drag.originalW - nextW
          : (drag.edge.includes('right') ? drag.originalX : centerX - nextW / 2);
        widget.y = drag.edge.includes('top')
          ? drag.originalY + drag.originalH - nextH
          : (drag.edge.includes('bottom') ? drag.originalY : centerY - nextH / 2);
        return;
      }
      if (drag.edge.includes('right')) {
        widget.w = Math.max(minW, Math.min(drag.originalW + dx, SLIDE_W - widget.x));
      }
      if (drag.edge.includes('bottom')) {
        widget.h = Math.max(minH, Math.min(drag.originalH + dy, SLIDE_H - widget.y));
      }
      if (drag.edge.includes('left')) {
        const opposite = drag.originalX + drag.originalW;
        const nextX = Math.max(0, Math.min(drag.originalX + dx, opposite - minW));
        widget.x = nextX;
        widget.w = opposite - nextX;
      }
      if (drag.edge.includes('top')) {
        const opposite = drag.originalY + drag.originalH;
        const nextY = Math.max(0, Math.min(drag.originalY + dy, opposite - minH));
        widget.y = nextY;
        widget.h = opposite - nextY;
      }
    }

    slidesRoot.addEventListener('dblclick', event => {
      const widgetEl = widgetAtEvent(event);
      if (!widgetEl || isOverviewEditing()) return;
      const structureCell = structureCellFromEvent(event, widgetEl);
      if (structureCell && widgetEl.classList.contains('structure-widget')
        && document.body.classList.contains('asm-edit-mode')) {
        event.preventDefault();
        event.stopPropagation();
        if (event.shiftKey || event.ctrlKey || event.metaKey) return;
        openStructureInlineEditor(widgetEl, structureCell, event);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      selectWidget(widgetEl.dataset.widgetId);
      const found = getWidget(widgetEl.dataset.widgetId);
      if (found.widget?.type === 'code') openCodeEditorModal();
    });

    slidesRoot.addEventListener('click', event => {
      const widgetEl = widgetAtEvent(event);
      if (!widgetEl || isOverviewEditing() || !document.body.classList.contains('asm-edit-mode')) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.stopImmediatePropagation) event.stopImmediatePropagation();
      if (suppressWidgetClick) {
        suppressWidgetClick = false;
        widgetPointerSelection = null;
        return;
      }
      const pointerSelection = widgetPointerSelection;
      widgetPointerSelection = null;
      const structureCell = structureCellFromEvent(event, widgetEl);
      const activeCell = structureCell && activeStructureInlineEditor
        ? structureCellContext(widgetEl, structureCell) : null;
      if (activeCell && activeCell.widget.type === 'table'
        && activeStructureInlineEditor.context.widgetId === activeCell.context.widgetId
        && activeStructureInlineEditor.key === activeCell.key) {
        // A Fabric text-selection gesture can synthesize its click on the SVG
        // glyph beneath the transparent editing canvas. Keep editing the same
        // cell instead of treating that click as a new table selection.
        return;
      }
      if (structureCell && getWidget(widgetEl.dataset.widgetId).widget?.type !== 'table'
        && widgetEl.classList.contains('structure-widget') && isAdditiveCellSelection(widgetEl)
        && (event.shiftKey || event.ctrlKey || event.metaKey)) {
        closeStructureInlineEditor(true);
        selectWidget(widgetEl.dataset.widgetId);
        selectStructureCell(widgetEl, structureCell, event);
        if (structureCellClickTimer) clearTimeout(structureCellClickTimer);
        structureCellClickTimer = null;
        openStructureStyleToolbar(widgetEl.dataset.widgetId);
        return;
      }
      if (event.shiftKey || event.ctrlKey || event.metaKey) {
        clearStructureCellSelection();
        toggleWidgetSelection(widgetEl.dataset.widgetId);
        return;
      }
      if (structureCell && widgetEl.classList.contains('structure-widget')) {
        if (getWidget(widgetEl.dataset.widgetId).widget?.type === 'table') {
          clearStructureCellSelection();
          selectWidget(widgetEl.dataset.widgetId);
          return;
        }
        const wasSelected = pointerSelection?.widgetId === widgetEl.dataset.widgetId
          ? pointerSelection.wasSelected
          : widgetEl.classList.contains('is-selected');
        if (!wasSelected) {
          clearStructureCellSelection();
          selectWidget(widgetEl.dataset.widgetId);
          return;
        }
        closeStructureInlineEditor(true);
        selectStructureCell(widgetEl, structureCell);
        if (structureCellClickTimer) clearTimeout(structureCellClickTimer);
        const widgetId = widgetEl.dataset.widgetId;
        structureCellClickTimer = setTimeout(() => {
          structureCellClickTimer = null;
          if (activeStructureInlineEditor || selectedStructureCell?.widgetId !== widgetId) return;
          selectWidget(widgetId);
          openStructureStyleToolbar(widgetId);
        }, 220);
        return;
      }
      clearStructureCellSelection();
      selectWidget(widgetEl.dataset.widgetId);
    }, true);

    slidesRoot.addEventListener('dragover', event => {
      if (!document.body.classList.contains('asm-edit-mode')) return;
      if (!event.dataTransfer.types.includes('application/x-asm-tool')) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    });

    slidesRoot.addEventListener('drop', event => {
      if (!document.body.classList.contains('asm-edit-mode')) return;
      const tool = event.dataTransfer.getData('application/x-asm-tool');
      if (!tool) return;
      event.preventDefault();
      addObject(tool, slidePointFromEvent(event));
    });

    slidesRoot.addEventListener('click', event => {
      if (!document.body.classList.contains('asm-edit-mode')) return;
      if (!pendingTool) return;
      const targetCanvas = event.target.closest('.upper-canvas, .lower-canvas, .fabric-host');
      if (!targetCanvas) return;
      exitWidgetEditorIfNeeded();
      addObject(pendingTool, slidePointFromEvent(event));
    });

    const richTextMime = 'application/x-algoshowmaker-rich-text';
    document.addEventListener('paste', event => {
      if (!document.body.classList.contains('asm-edit-mode') || isOverviewEditing()) return;
      const canvas = currentFabricCanvas(), object = canvas?.getActiveObject();
      const textEditing = object?.isEditing && event.target === object.hiddenTextarea;
      const cellEditing = event.target.closest?.('.structure-inline-value-input');
      if (isEditableDomTarget(event) && !textEditing && !cellEditing) return;
      const data = event.clipboardData;
      const custom = data?.getData('application/x-algoshowmaker-objects');
      const text = data?.getData('text/plain') || '';
      const prefix = 'AlgoShowMaker objects:';
      if (!custom && !text.startsWith(prefix)) return;
      const encoded = custom || text.slice(prefix.length);
      let payload;
      try { payload = JSON.parse(encoded); } catch {}
      const valid = payload?.format === 'AlgoShowMaker.objects' && payload.version === 1
        && Array.isArray(payload.fabric) && Array.isArray(payload.widgets)
        && payload.fabric.length + payload.widgets.length > 0
        && [...payload.fabric, ...payload.widgets].every(item => item && typeof item === 'object'
          && !Array.isArray(item) && typeof item.type === 'string' && item.type.length > 0);
      const legacy = encoded === objectClipboard.token
        && objectClipboard.fabric.length + objectClipboard.widgets.length > 0;
      // Old image copies already carry their full image data in a separate MIME.
      if (!valid && !legacy && data?.getData('application/x-algoshowmaker-images')) return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (!valid && !legacy) {
        setCloudStatus('error', '無法貼上物件：剪貼簿資料已失效或不完整，請回到原投影片重新複製。');
        return;
      }
      if (!canvas || getSlide()?.kind === 'algorithm-animation') {
        setCloudStatus('error', '請切換到一般投影片後再貼上物件。');
        return;
      }
      if (valid) objectClipboard = { fabric: clone(payload.fabric), widgets: clone(payload.widgets),
        token: payload.token || randomId(), cut: false, nativeCopied: true };
      if (textEditing) object.exitEditing();
      if (cellEditing) closeStructureInlineEditor(true);
      exitWidgetEditorIfNeeded();
      void pasteCurrentObjects().catch(error => setCloudStatus('error', `物件貼上失敗：${error?.message || '請重新複製後再試'}`));
    }, true);
    document.addEventListener('paste', event => {
      if (!document.body.classList.contains('asm-edit-mode') || isOverviewEditing()) return;
      const canvas = currentFabricCanvas(), object = canvas?.getActiveObject();
      const textEditing = object?.isEditing && event.target === object.hiddenTextarea;
      const cellEditing = event.target.closest?.('.structure-inline-value-input');
      if (isEditableDomTarget(event) && !textEditing && !cellEditing) return;
      const clipboard = event.clipboardData;
      let images = null;
      try {
        const payload = JSON.parse(clipboard?.getData('application/x-algoshowmaker-images') || 'null');
        if (payload?.version === 1 && Array.isArray(payload.images) && payload.images.length
          && payload.images.every(image => image?.type === 'image' && typeof image.src === 'string'
            && /^(data:image\/|blob:|https?:\/\/)/i.test(image.src))) images = payload.images;
      } catch {}
      const file = Array.from(clipboard?.items || []).find(item => item.kind === 'file' && item.type.startsWith('image/'))?.getAsFile()
        || Array.from(clipboard?.files || []).find(file => file.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|avif|svg)$/i.test(file.name));
      let source = null;
      if (!images && !file) {
        const html = clipboard?.getData('text/html');
        if (html) {
          const doc = new DOMParser().parseFromString(html, 'text/html');
          const candidates = doc.querySelectorAll('img[src]');
          if (candidates.length === 1 && !doc.body.textContent.trim()) {
            const value = candidates[0].getAttribute('src');
            if (/^(data:image\/|blob:|https?:\/\/)/i.test(value)) source = value;
          }
        }
      }
      if (!images && !file && !source) return;
      if (getSlide()?.kind === 'algorithm-animation' || !canvas) return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (textEditing) object.exitEditing();
      if (cellEditing) closeStructureInlineEditor(true);
      exitWidgetEditorIfNeeded();
      const fail = error => setCloudStatus('error', `圖片貼上失敗：${error?.message || '無法讀取圖片，請重新複製圖片後再試'}`);
      if (images) {
        objectClipboard = { fabric: clone(images), widgets: [], token: randomId(), cut: false, nativeCopied: true };
        void pasteCurrentObjects().catch(fail);
        return;
      }
      const destination = { canvas, slide: getSlide() };
      const insert = blob => {
        const reader = new FileReader();
        reader.onerror = () => fail(reader.error);
        reader.onload = () => insertImageFromDataUrl(reader.result, SLIDE_W / 2 - 160, SLIDE_H / 2 - 100, destination);
        reader.readAsDataURL(blob);
      };
      if (file) insert(file);
      else if (source.startsWith('data:image/')) insertImageFromDataUrl(source, SLIDE_W / 2 - 160, SLIDE_H / 2 - 100, destination);
      else void fetch(source).then(response => {
        if (!response.ok) throw new Error('圖片來源無法讀取，請使用「複製圖片」再試');
        return response.blob();
      }).then(insert).catch(fail);
    }, true);
    const textStyleFields = ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fill',
      'stroke', 'strokeWidth', 'underline', 'overline', 'linethrough', 'textBackgroundColor', 'deltaY'];
    const pickTextStyle = source => Object.fromEntries(textStyleFields
      .filter(key => typeof source?.[key] === 'string' || typeof source?.[key] === 'number' || typeof source?.[key] === 'boolean')
      .map(key => [key, source[key]]));
    document.addEventListener('copy', event => {
      const object = currentFabricCanvas()?.getActiveObject();
      if (!object?.isEditing || event.target !== object.hiddenTextarea
        || object.selectionStart === object.selectionEnd || !event.clipboardData) return;
      const previousStyles = object.styles;
      try {
        // Copy authored styles rather than generated superscript/subscript sizes.
        if (object.asmInlineScripts) object.styles = object.asmInlineScriptBaseStyles || object.styles;
        const text = object.getSelectedText();
        const authoredStyles = object.getSelectionStyles(object.selectionStart, object.selectionEnd, true).map(pickTextStyle);
        object.styles = previousStyles;
        const styles = object.getSelectionStyles(object.selectionStart, object.selectionEnd, true).map(pickTextStyle);
        const base = { ...pickTextStyle(object), textAlign: object.textAlign, lineHeight: object.lineHeight,
          asmInlineScripts: object.asmInlineScripts !== false };
        event.clipboardData.setData('text/plain', text);
        event.clipboardData.setData(richTextMime, JSON.stringify({ version: 1, text, styles, authoredStyles, base }));
        event.preventDefault();
      } finally { object.styles = previousStyles; }
    }, true);
    document.addEventListener('paste', event => {
      if (!document.body.classList.contains('asm-edit-mode') || isOverviewEditing()) return;
      let payload;
      try { payload = JSON.parse(event.clipboardData?.getData(richTextMime) || 'null'); } catch { return; }
      if (payload?.version !== 1 || typeof payload.text !== 'string' || payload.text !== event.clipboardData?.getData('text/plain')
        || !Array.isArray(payload.styles) || payload.styles.length !== f().util.string.graphemeSplit(payload.text).length) return;
      const object = currentFabricCanvas()?.getActiveObject();
      const editing = object?.isEditing && event.target === object.hiddenTextarea;
      // Editable DOM fields and selected structure cells retain their native/value paste behavior.
      if ((!editing && isEditableDomTarget(event)) || (!editing && selectedStructureCell)) return;
      payload.styles = payload.styles.map(pickTextStyle);
      payload.authoredStyles = Array.isArray(payload.authoredStyles) && payload.authoredStyles.length === payload.styles.length
        ? payload.authoredStyles.map(pickTextStyle) : payload.styles;
      payload.base = { ...pickTextStyle(payload.base),
        textAlign: ['left', 'center', 'right', 'justify'].includes(payload.base?.textAlign) ? payload.base.textAlign : 'left',
        lineHeight: Number.isFinite(payload.base?.lineHeight) ? payload.base.lineHeight : 1.16,
        asmInlineScripts: payload.base?.asmInlineScripts !== false };
      event.preventDefault(); event.stopImmediatePropagation();
      if (editing) {
        restoreInlineScriptEditingBase(object);
        const start = object.selectionStart;
        object.insertChars(payload.text, object.asmInlineScripts ? payload.authoredStyles : payload.styles, start, object.selectionEnd);
        object.selectionStart = object.selectionEnd = start + payload.styles.length;
        // insertChars updates the Fabric model, while _updateTextarea only
        // synchronizes selection/position. Update the native value first so
        // the next input cannot replace the pasted fragment with stale text.
        object.hiddenTextarea.value = object.text;
        object._updateTextarea(); object.hiddenTextarea.focus();
        currentFabricCanvas().fire('text:changed', { target: object });
        currentFabricCanvas().requestRenderAll();
      } else {
        exitWidgetEditorIfNeeded();
        addObject('text', { x: SLIDE_W / 2, y: SLIDE_H / 2 }, payload.text, payload);
      }
    }, true);
    document.addEventListener('paste', event => {
      if (!document.body.classList.contains('asm-edit-mode')) return;
      if (isEditableDomTarget(event) || isTypingInFabric(currentFabricCanvas()) || isOverviewEditing()) return;
      const clipboard = event.clipboardData;
      const token = clipboard?.getData('application/x-algoshowmaker-objects');
      const text = clipboard?.getData('text/plain');
      // Object envelopes (including legacy tokens) were handled in capture.
      if (text && cellInteractions.paste(text)) {
        event.preventDefault();
        return;
      }
      if (text && window.ASMSlideVideo.looksLikeYouTubeUrl(text) && getSlide()?.kind !== 'algorithm-animation') {
        event.preventDefault();
        exitWidgetEditorIfNeeded();
        addVideoWidget(text.trim());
        return;
      }
      if (text) {
        event.preventDefault();
        exitWidgetEditorIfNeeded();
        addObject('text', { x: SLIDE_W / 2, y: SLIDE_H / 2 }, text.replace(/\r\n?/g, '\n'));
      } else if (!token && objectClipboard.nativeCopied === false) {
        event.preventDefault();
        void pasteCurrentObjects();
      }
    });

    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && structureContextMenu && !structureContextMenu.hidden) {
        event.preventDefault();
        event.stopPropagation();
        hideStructureContextMenu();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's' && codeEditorModal && !codeEditorModal.hidden) {
        event.preventDefault();
        saveCodeEditorModal();
        return;
      }
      if (event.key === 'Escape' && codeEditorModal && !codeEditorModal.hidden) {
        event.preventDefault();
        closeCodeEditorModal();
        return;
      }
      if (event.key === 'Escape' && editingAlgorithmFrame) {
        event.preventDefault();
        closeAlgorithmEditor();
        return;
      }
      if (event.key === 'Escape' && document.body.classList.contains('asm-edit-mode')) {
        event.preventDefault();
        event.stopPropagation();
        if (event.stopImmediatePropagation) event.stopImmediatePropagation();
        if (customOverviewOpen) closeCustomOverview();
        else openCustomOverview();
        return;
      }

      if (customOverviewOpen && (event.ctrlKey || event.metaKey)) {
        const key = event.key.toLowerCase();
        if (['a', 'c', 'x', 'v'].includes(key)) {
          event.preventDefault();
          event.stopPropagation();
          if (event.stopImmediatePropagation) event.stopImmediatePropagation();
          if (key === 'a') selectAllCustomOverviewSlides();
          if (key === 'c') copyCustomOverviewSlides();
          if (key === 'x') cutCustomOverviewSlides();
          if (key === 'v') pasteCustomOverviewSlides();
          return;
        }
      }

      const editingText = currentFabricCanvas()?.getActiveObject();
      const isFabricTextarea = editingText?.isEditing && event.target === editingText.hiddenTextarea;
      const historyKey = (event.ctrlKey || event.metaKey) && ['z', 'y'].includes(event.key.toLowerCase());
      if (isFabricTextarea && historyKey) {
        if (event.isComposing || editingText.inCompositionMode || event.keyCode === 229) return;
        event.preventDefault();
        if (event.key.toLowerCase() === 'y' || event.shiftKey) redo();
        else undo();
        return;
      }
      if (isEditableDomTarget(event)) return;

      if (cellInteractions.type(event)) return;

      if (document.body.classList.contains('asm-edit-mode') && !isOverviewEditing() && (event.ctrlKey || event.metaKey) && !isEditableDomTarget(event)) {
        const canvas = currentFabricCanvas();
        if (!canvas || !isTypingInFabric(canvas)) {
          const key = event.key.toLowerCase();
          const hasSelection = activeFabricObjects().length > 0 || selectedWidgetIdsInCurrentSlide().length > 0;
          if (key === 'a') {
            event.preventDefault();
            selectAllCurrentObjects();
            return;
          }
          if (key === 'c' && hasSelection) {
            event.preventDefault();
            copyCurrentObjects();
            return;
          }
          if (key === 'x' && hasSelection) {
            event.preventDefault();
            cutCurrentObjects();
            return;
          }
          // Native paste decides between external text/images and complete object data.
        }
      }

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'y') {
        event.preventDefault();
        redo();
        return;
      }

      if (!document.body.classList.contains('asm-edit-mode')) return;
      if (event.key !== 'Delete' && event.key !== 'Backspace') return;

      if (isOverviewEditing()) {
        event.preventDefault();
        deleteOverviewSelectedSlide();
        return;
      }

      if (deleteCurrentObjectSelection()) event.preventDefault();
    });

    document.addEventListener('keyup', event => {
      if (event.target.closest && event.target.closest('#objectToolbar, #ttsObjectEditorPopover, #iroPopup')) return;
      const canvas = currentFabricCanvas();
      if (canvas) updateObjectToolbar(canvas.getActiveObject(), canvas);
    });

    document.addEventListener('mouseup', event => {
      if (event.target.closest && event.target.closest('#objectToolbar, #ttsObjectEditorPopover, #iroPopup')) return;
      const canvas = currentFabricCanvas();
      if (canvas) updateObjectToolbar(canvas.getActiveObject(), canvas);
    });
  }

  function isTypingInFabric(canvas) {
    const active = canvas.getActiveObject();
    return !!(active && active.isEditing);
  }

  function getTextTarget() {
    const canvas = currentFabricCanvas();
    const active = canvas && canvas.getActiveObject();
    if (active && isTextObject(active)) {
      const start = Number(active.selectionStart) || 0;
      const end = Number(active.selectionEnd) || start;
      if (start !== end) {
        textSelection = { object: active, start, end };
        return { canvas, object: active, start, end };
      }
      if (active.isEditing) {
        const line = lineRangeAtCursor(active, start);
        textSelection = { object: active, start: line.start, end: line.end, objectStyle: line.start === line.end };
        return { canvas, object: active, start: line.start, end: line.end, objectStyle: line.start === line.end };
      }
      textSelection = null;
      return {
        canvas,
        object: active,
        start: 0,
        end: typeof active.text === 'string' ? active.text.length : 0,
        objectStyle: true
      };
    }
    if (canvas && textSelection && textSelection.object && canvas.getObjects().includes(textSelection.object)) {
      return { canvas, object: textSelection.object, start: textSelection.start, end: textSelection.end };
    }
    return {};
  }

  // -----------------------------------------------------------------------------
  // 物件工具列、文字樣式與顏色選擇器
  // 工具列依目前 Fabric 選取動態顯示；連續顏色輸入延遲合併歷史，結束互動時再建立正式快照。
  // -----------------------------------------------------------------------------
  function applyShapeStyle(style, { history = true, persist = true } = {}) {
    const canvas = currentFabricCanvas();
    if (!canvas) return;
    const active = canvas.getActiveObject();
    if (!active || isTextObject(active) || isImageObject(active)) return;
    const patch = { ...style };
    if ('strokeWidth' in patch) {
      const oldPattern = shapeDashArray('dashed', Number(active.strokeWidth) || 1);
      if (Array.isArray(active.strokeDashArray) && active.strokeDashArray.length === oldPattern.length
        && active.strokeDashArray.every((value, index) => value === oldPattern[index])) {
        patch.strokeDashArray = shapeDashArray('dashed', Number(patch.strokeWidth) || 1);
      }
      applyInwardShapeStrokeWidth(active, patch.strokeWidth);
      delete patch.strokeWidth;
    }
    if ('cornerRadius' in patch) {
      if (active.type !== 'rect') return;
      patch.cornerRadius = Math.max(0, Number(patch.cornerRadius) || 0);
      patch.rx = patch.cornerRadius;
      patch.ry = patch.cornerRadius;
    }
    if ('arrowHeadSize' in patch) {
      if (shapeType(active) !== 'arrow') return;
      patch.arrowHeadSize = Math.max(6, Math.min(80, Number(patch.arrowHeadSize) || 24));
    }
    if ('arrowHeadStyle' in patch) {
      if (shapeType(active) !== 'arrow') return;
      patch.arrowHeadStyle = ['open', 'triangle', 'diamond', 'circle'].includes(patch.arrowHeadStyle)
        ? patch.arrowHeadStyle
        : 'open';
    }
    active.set(patch);
    active.setCoords();
    canvas.requestRenderAll();
    if (persist) syncCurrentSlideCanvas({ history });
    updateObjectToolbar(active, canvas);
  }

  function replaceSelectedShape(type) {
    const canvas = currentFabricCanvas();
    const active = canvas?.getActiveObject();
    if (!canvas || !isShapeObject(active) || !['rect', 'circle', 'triangle', 'line', 'arrow'].includes(type) || shapeType(active) === type) return;
    finishFabricAutoAnimation();
    const index = canvas.getObjects().indexOf(active);
    const center = active.getCenterPoint();
    const width = Math.max(4, (Number(active.width) || (Number(active.radius) || 2) * 2) * Math.abs(Number(active.scaleX) || 1));
    const height = Math.max(4, (Number(active.height) || (Number(active.radius) || 2) * 2) * Math.abs(Number(active.scaleY) || 1));
    const replacement = createShape(type, 0, 0);
    const animation = normalizeAnimationSettings(active);
    replacement.set({
      fill: active.fill,
      stroke: active.stroke,
      strokeWidth: Number(active.strokeWidth) || 0,
      strokeUniform: true,
      strokeDashArray: ['line', 'arrow'].includes(type)
        ? shapeDashArray(shapePreferences.lineStyle, Number(active.strokeWidth) || 1)
        : (Array.isArray(active.strokeDashArray) ? [...active.strokeDashArray] : active.strokeDashArray),
      angle: Number(active.angle) || 0,
      opacity: Number.isFinite(Number(active.opacity)) ? Number(active.opacity) : 1,
      ...animation,
      fragmentProxyId: active.fragmentProxyId || randomId()
    });
    if (type === 'circle') {
      replacement.set({ radius: Math.max(2, Math.min(width, height) / 2), scaleX: 1, scaleY: 1 });
    } else if (type === 'rect' || type === 'triangle') {
      replacement.set({ width, height, scaleX: 1, scaleY: 1 });
    } else {
      replacement.set({ x1: -width / 2, y1: 0, x2: width / 2, y2: 0, scaleX: 1, scaleY: 1 });
    }
    if (type === 'rect') {
      const radius = Math.max(0, Number(active.cornerRadius) || Number(active.rx) || 0);
      replacement.set({ cornerRadius: radius, rx: radius, ry: radius });
    }
    if (type === 'arrow') {
      replacement.set({
        arrowHeadSize: Math.max(6, Math.min(80, Number(active.arrowHeadSize) || 24)),
        arrowHeadStyle: shapePreferences.arrowHeadStyle
      });
    }
    configureObject(replacement);
    replacement.setPositionByOrigin(center, 'center', 'center');
    replacement.setCoords();
    suppressCanvasSave = true;
    try {
      canvas.remove(active);
      canvas.insertAt(replacement, index, false);
      canvas.setActiveObject(replacement);
    } finally {
      suppressCanvasSave = false;
    }
    canvas.requestRenderAll();
    syncCurrentSlideCanvas();
    updateObjectToolbar(replacement, canvas);
  }

  function applyInwardShapeStrokeWidth(obj, value) {
    const nextStrokeWidth = Math.max(0, Number(value) || 0);
    const previousStrokeWidth = Math.max(0, Number(obj.strokeWidth) || 0);
    const delta = nextStrokeWidth - previousStrokeWidth;
    if (Math.abs(delta) < 0.001) return;
    if (obj.type === 'line' || obj.type === 'path') {
      obj.set({ strokeWidth: nextStrokeWidth, strokeUniform: true });
      return;
    }
    const center = obj.getCenterPoint();
    const scaleX = Math.max(0.001, Math.abs(Number(obj.scaleX) || 1));
    const scaleY = Math.max(0.001, Math.abs(Number(obj.scaleY) || 1));
    if (obj.type === 'circle') {
      const diameter = Math.max(4, (Number(obj.radius) || 2) * 2);
      obj.set({
        scaleX: Math.max(0.01, (diameter * scaleX - delta) / diameter),
        scaleY: Math.max(0.01, (diameter * scaleY - delta) / diameter)
      });
    } else {
      obj.set({
        width: Math.max(4, (Number(obj.width) || 4) - delta / scaleX),
        height: Math.max(4, (Number(obj.height) || 4) - delta / scaleY)
      });
    }
    obj.set({ strokeWidth: nextStrokeWidth, strokeUniform: true });
    obj.setPositionByOrigin(center, 'center', 'center');
  }

  function updateObjectToolbar(obj, canvas) {
    refreshShapeChoiceIcons(obj);
    if (!obj || !document.body.classList.contains('asm-edit-mode')) {
      hideObjectToolbar();
      return;
    }
    showFabricObjectEditor(obj);
    if (isImageObject(obj)) {
      hideObjectToolbar({ keepAnimation: true });
      return;
    }
    const activeTtsKey = isTextObject(obj) && obj.ttsObjectId ? `fabric:${obj.ttsObjectId}` : null;
    if (ttsObjectEditorPopover && !ttsObjectEditorPopover.hidden && activeTtsKey !== expandedTtsObjectKey) {
      closeTtsObjectEditor();
    }
    if (isTextObject(obj)) {
      if (obj.isEditing && obj.selectionStart !== obj.selectionEnd) {
        textSelection = { object: obj, start: obj.selectionStart, end: obj.selectionEnd };
      } else if (obj.isEditing) {
        const line = lineRangeAtCursor(obj, obj.selectionStart);
        textSelection = { object: obj, start: line.start, end: line.end, objectStyle: line.start === line.end };
      } else {
        textSelection = null;
      }
    }

    objectToolbar.classList.toggle('is-shape', !isTextObject(obj));
    if (ttsObjectBtn) {
      ttsObjectBtn.hidden = !isTextObject(obj) || canvas?.getActiveObject()?.type === 'activeSelection';
    }
    if (isTextObject(obj)) {
      const style = getTextSelectionStyle(obj);
      fontFamilySelect.value = style.fontFamily || obj.fontFamily || DEFAULT_FONT_FAMILY;
      fontFamilySelect.style.fontFamily = `"${fontFamilySelect.value.replaceAll('"', '\\"')}"`;
      fontSizeInput.value = Math.round(style.fontSize || obj.fontSize || 18);
      boldBtn.classList.toggle('is-active', (style.fontWeight || obj.fontWeight) === 'bold');
      italicBtn.classList.toggle('is-active', (style.fontStyle || obj.fontStyle) === 'italic');
      underlineBtn.classList.toggle('is-active', !!(style.underline ?? obj.underline));
      strikeBtn.classList.toggle('is-active', !!(style.linethrough ?? obj.linethrough));
      inlineScriptsBtn?.classList.toggle('is-active', !!obj.asmInlineScripts);
      inlineScriptsBtn?.setAttribute('aria-pressed', String(!!obj.asmInlineScripts));
      updateAlignButton(obj.textAlign || 'left');
      updateListButton(obj);
      updateTextColorButton(obj);
    } else {
      const strokeWidth = Number.isFinite(Number(obj.strokeWidth)) ? Number(obj.strokeWidth) : 0;
      const cornerRadius = Number.isFinite(Number(obj.cornerRadius)) ? Number(obj.cornerRadius) : (Number(obj.rx) || 0);
      const strokeColor = normalizeColor(obj.stroke || '#875bc7');
      const fillColor = normalizeColor(obj.fill || '#eee7fb');
      shapeStrokeBtn.style.setProperty('--shape-stroke-color', strokeColor);
      shapeStrokeBtn.style.setProperty('--shape-stroke-width', `${Math.max(1, Math.min(9, strokeWidth))}px`);
      shapeStrokeBtn.style.setProperty('--shape-corner-radius', `${Math.min(12, cornerRadius)}px`);
      shapeColorBtn.style.setProperty('--shape-fill-color', fillColor);
      shapeStrokeWidthInput.value = String(strokeWidth);
      shapeStrokeWidthValue.value = String(strokeWidth);
      shapeCornerRadiusControls.hidden = obj.type !== 'rect';
      shapeCornerRadiusInput.value = String(cornerRadius);
      shapeCornerRadiusValue.value = String(cornerRadius);
      const arrow = shapeType(obj) === 'arrow';
      const arrowHeadSize = Math.max(6, Math.min(80, Number(obj.arrowHeadSize) || 24));
      shapeArrowControls.hidden = !arrow;
      shapeArrowSizeInput.value = String(arrowHeadSize);
      shapeArrowSizeValue.value = String(arrowHeadSize);
      const arrowHeadStyle = ['open', 'triangle', 'diamond', 'circle'].includes(obj.arrowHeadStyle) ? obj.arrowHeadStyle : 'open';
      for (const button of shapeArrowStyleChoices.querySelectorAll('[data-arrow-head-style]')) {
        button.setAttribute('aria-pressed', String(button.dataset.arrowHeadStyle === arrowHeadStyle));
      }
      const lineStyle = obj.strokeDashArray?.some(value => Number(value) > 0) ? 'dashed' : 'solid';
      for (const button of shapeLineStyleChoices.querySelectorAll('[data-line-style]')) {
        button.setAttribute('aria-pressed', String(button.dataset.lineStyle === lineStyle));
      }
    }
    const rect = fabricSlideRect(canvas);
    const bounds = obj.getBoundingRect(true, true);
    const scaleX = rect.width / SLIDE_W;
    const scaleY = rect.height / SLIDE_H;
    objectToolbar.hidden = isShapeObject(obj);
    const toolbarHeight = objectToolbar.offsetHeight || 44;
    const toolbarWidth = objectToolbar.offsetWidth || 44;
    const rotationControlClearance = 56 * scaleY;
    const desiredLeft = rect.left + (bounds.left + bounds.width / 2) * scaleX;
    const halfToolbarWidth = toolbarWidth / 2;
    objectToolbar.style.left = `${Math.min(
      window.innerWidth - halfToolbarWidth - 8,
      Math.max(halfToolbarWidth + 8, desiredLeft)
    )}px`;
    const toolbarTop = Math.max(8, rect.top + bounds.top * scaleY - toolbarHeight - rotationControlClearance);
    objectToolbar.dataset.baseTop = String(toolbarTop);
    objectToolbar.style.top = `${toolbarTop}px`;
    objectToolbar.style.transform = 'translateX(-50%)';
    positionTtsObjectEditor();
  }

  function commitPendingColorHistory() {
    if (!pendingColorHistory) return;
    clearTimeout(pendingHistoryTimer);
    pendingHistoryTimer = null;
    pendingColorHistory = false;
    pushHistorySnapshot();
  }

  function scheduleHistorySnapshot(delay = 360) {
    pendingColorHistory = true;
    clearTimeout(pendingHistoryTimer);
    pendingHistoryTimer = setTimeout(commitPendingColorHistory, delay);
  }

  function hideObjectToolbar({ keepAnimation = false } = {}) {
    restoreColorSwatchPreview();
    commitPendingColorHistory();
    objectToolbar.hidden = true;
    closeTtsObjectEditor();
    iroPopup.hidden = true;
    if (!keepAnimation && !selectedWidgetId) hideAnimationEditor();
  }

  function exitWidgetEditorIfNeeded() {
    if (!selectedWidgetIdsInCurrentSlide().length) return;
    clearWidgetSelection();
  }

  function fabricObjectAtPoint(event) {
    const canvas = currentFabricCanvas();
    if (!canvas || !canvas.upperCanvasEl) return null;
    if (typeof canvas.findTarget === 'function') {
      const target = canvas.findTarget(event, false);
      if (target && target.visible !== false) return target;
    }
    return fabricObjectBoundsAtPoint(event, canvas);
  }

  function fabricObjectBoundsAtPoint(event, canvas = currentFabricCanvas(), objects = null) {
    if (!canvas) return null;
    const rect = fabricSlideRect(canvas);
    if (!rect) return null;
    const x = ((event.clientX - rect.left) / rect.width) * SLIDE_W;
    const y = ((event.clientY - rect.top) / rect.height) * SLIDE_H;
    return (objects || canvas.getObjects()).slice().reverse().find(obj => {
      if (!obj.visible) return false;
      if (isSegmentObject(obj)) return segmentContainsScenePoint(obj, new (f().Point)(x, y));
      const point = f().util.transformPoint(new (f().Point)(x, y), f().util.invertTransform(obj.calcTransformMatrix()));
      const halfWidth = (obj.width + (obj.strokeWidth || 0)) / 2;
      const halfHeight = (obj.height + (obj.strokeWidth || 0)) / 2;
      return Math.abs(point.x) <= halfWidth && Math.abs(point.y) <= halfHeight;
    }) || null;
  }

  function widgetZIndex(el) {
    return Number(getComputedStyle(el).zIndex) || 0;
  }

  function fabricSlideRect(canvas = currentFabricCanvas()) {
    const host = canvas?.upperCanvasEl?.closest?.('.fabric-host');
    return (host || canvas?.upperCanvasEl)?.getBoundingClientRect();
  }

  function fabricZIndex(obj) {
    return Number.isFinite(Number(obj?.layerIndex)) ? Number(obj.layerIndex) : FABRIC_LAYER_INDEX;
  }

  function widgetElementAtPoint(event) {
    const slide = getSlide();
    const layer = slide && document.querySelector(`.widget-layer[data-slide-id="${slide.id}"]`);
    if (!layer) return null;
    return Array.from(layer.querySelectorAll('.slide-widget'))
      .filter(el => {
        const widget = slide.widgets.find(value => value.id === el.dataset.widgetId);
        if (!widget) return false;
        const rect = layer.getBoundingClientRect();
        if (!rect.width || !rect.height || widget.visible === false) return false;
        return window.AlgoStructureRenderer.containsSlidePoint(widget, {
          x: (event.clientX - rect.left) * SLIDE_W / rect.width,
          y: (event.clientY - rect.top) * SLIDE_H / rect.height
        });
      })
      .sort((a, b) => widgetZIndex(b) - widgetZIndex(a))[0] || null;
  }

  function widgetAtEvent(event) {
    if (!event.target.closest?.('.slide-widget, .upper-canvas, .lower-canvas, .fabric-host')) return null;
    return topWidgetAboveFabricAtPoint(event);
  }

  function topWidgetAboveFabricAtPoint(event) {
    const widgetHit = widgetElementAtPoint(event);
    if (!widgetHit) return null;
    const fabricHit = fabricObjectAtPoint(event);
    return !fabricHit || widgetZIndex(widgetHit) > fabricZIndex(fabricHit) ? widgetHit : null;
  }

  function widgetClaimableThroughCanvas(event) {
    if (!document.body.classList.contains('asm-edit-mode') || isOverviewEditing()) return null;
    if (!event.target.closest?.('.upper-canvas, .lower-canvas, .fabric-host')) return null;
    return widgetAtEvent(event);
  }

  function isTextObject(obj) {
    return !!(obj && obj.type && obj.type.toLowerCase().includes('text'));
  }

  function restoreInlineScriptEditingBase(obj) {
    if (!obj?.asmInlineScripts || !obj.isEditing) return;
    obj.styles = window.ASMInlineScripts.copyStyles(obj.asmInlineScriptBaseStyles || {});
    obj.__asmInlineScriptEditingFormatted = false;
    obj.initDimensions();
    obj.setCoords();
    obj.dirty = true;
  }

  function bindInlineScriptEditingInput(obj) {
    unbindInlineScriptEditingInput(obj);
    if (!obj?.hiddenTextarea) return;
    const handler = event => {
      if (event?.inputType === 'historyUndo' || event?.inputType === 'historyRedo') return;
      restoreInlineScriptEditingBase(obj);
    };
    obj.__asmInlineScriptBeforeInput = handler;
    obj.hiddenTextarea.addEventListener('beforeinput', handler, true);
  }

  function unbindInlineScriptEditingInput(obj) {
    if (!obj?.hiddenTextarea || !obj.__asmInlineScriptBeforeInput) return;
    obj.hiddenTextarea.removeEventListener('beforeinput', obj.__asmInlineScriptBeforeInput, true);
    delete obj.__asmInlineScriptBeforeInput;
  }

  function applyInlineScripts(obj, { allowEditing = false } = {}) {
    if (!obj?.asmInlineScripts || !isTextObject(obj) || (obj.isEditing && !allowEditing)) return;
    obj.styles = window.ASMInlineScripts.format(
      obj.text, obj.asmInlineScriptBaseStyles || {}, obj.fontSize
    );
    obj.initDimensions();
    obj.setCoords();
    obj.dirty = true;
    refreshEditingTextCursor(obj);
    obj.canvas?.requestRenderAll();
  }

  function refreshEditingTextCursor(obj) {
    if (!isTextObject(obj) || !obj.isEditing) return;
    // Fabric calculates a cursor before our inline formatting / auto width.
    // Discard those offsets after dimensions change without changing the native
    // textarea selection, which is also the source of IME composition state.
    obj.cursorOffsetCache = {};
    obj.updateTextareaPosition?.();
    if (obj.canvas?.contextTop) obj.canvas.clearContext(obj.canvas.contextTop);
    obj.renderCursorOrSelection?.();
  }

  function toggleInlineScripts() {
    const { canvas, object } = activeTextObject();
    if (!canvas || !object) return;
    if (object.isEditing) object.exitEditing();
    if (object.asmInlineScripts) {
      object.asmInlineScripts = false;
      object.styles = window.ASMInlineScripts.copyStyles(object.asmInlineScriptBaseStyles || {});
      object.asmInlineScriptBaseStyles = null;
      object.initDimensions();
      object.setCoords();
    } else {
      object.asmInlineScripts = true;
      object.asmInlineScriptBaseStyles = window.ASMInlineScripts.copyStyles(object.styles);
      applyInlineScripts(object);
    }
    fitAutoTextWidth(object, canvas);
    canvas.requestRenderAll();
    syncCurrentSlideCanvas();
    updateObjectToolbar(object, canvas);
  }

  function isImageObject(obj) {
    return !!(obj && obj.type && obj.type.toLowerCase().includes('image'));
  }

  function isShapeObject(obj) {
    return !!(obj && (['rect', 'circle', 'triangle', 'line'].includes(obj.type) || obj.asmShapeType === 'arrow'));
  }

  function shapeType(obj) {
    return obj?.asmShapeType || obj?.type || '';
  }

  function getTextSelectionStyle(obj) {
    const target = getTextTarget();
    if (target.object === obj) return getTextStyleForRange(obj, target.start, target.end);
    const start = Number(obj?.selectionStart) || 0;
    const end = Number(obj?.selectionEnd) || start;
    return getTextStyleForRange(obj, start, end);
  }

  function applyTextStyle(style, { history = true, persist = true } = {}) {
    const target = getTextTarget();
    if (!target.canvas || !target.object) return;
    if (target.objectStyle || target.start === target.end) {
      target.object.set(style);
    } else if (target.object.setSelectionStyles) {
      target.object.setSelectionStyles(style, target.start, target.end);
    }
    if (target.object.asmInlineScripts) {
      if (target.object.isEditing) {
        target.object.asmInlineScriptBaseStyles = window.ASMInlineScripts.copyStyles(target.object.styles);
      } else {
        applyInlineScripts(target.object);
      }
    }
    fitAutoTextWidth(target.object, target.canvas);
    target.object.dirty = true;
    target.object.setCoords();
    target.canvas.requestRenderAll();
    if (persist) syncCurrentSlideCanvas({ history });
    updateObjectToolbar(target.object, target.canvas);
  }

  function toggleTextStyle(key, onValue, offValue) {
    const target = getTextTarget();
    if (!target.object) return;
    const style = getTextStyleForRange(target.object, target.start, target.end);
    const current = style[key] ?? target.object[key];
    applyTextStyle({ [key]: current === onValue ? offValue : onValue });
  }

  function activeTextObject() {
    const canvas = currentFabricCanvas();
    const active = canvas && canvas.getActiveObject();
    if (active && isTextObject(active)) return { canvas, object: active };
    if (canvas && textSelection && textSelection.object && canvas.getObjects().includes(textSelection.object)) {
      return { canvas, object: textSelection.object };
    }
    return {};
  }

  function applyTextObjectStyle(style, { history = true } = {}) {
    const target = activeTextObject();
    if (!target.canvas || !target.object) return;
    target.object.set(style);
    if (target.object.asmInlineScripts) applyInlineScripts(target.object);
    fitAutoTextWidth(target.object, target.canvas);
    target.object.setCoords();
    target.canvas.requestRenderAll();
    syncCurrentSlideCanvas({ history });
    updateObjectToolbar(target.object, target.canvas);
  }

  function cycleTextAlign() {
    const target = activeTextObject();
    if (!target.object) return;
    const order = ['left', 'center', 'right'];
    const current = target.object.textAlign || 'left';
    const next = order[(order.indexOf(current) + 1) % order.length] || 'left';
    applyTextObjectStyle({ textAlign: next });
  }

  function updateAlignButton(align = 'left') {
    const icon = alignCycleBtn?.querySelector('.align-icon');
    if (!icon) return;
    icon.classList.remove('align-left-icon', 'align-center-icon', 'align-right-icon');
    icon.classList.add(`align-${align}-icon`);
    alignCycleBtn.dataset.align = align;
    alignCycleBtn.classList.toggle('is-active', align !== 'left');
  }

  function lineRanges(text) {
    let offset = 0;
    return text.split('\n').map(line => {
      const range = { text: line, start: offset, end: offset + line.length };
      offset += line.length + 1;
      return range;
    });
  }

  function lineRangeAtCursor(obj, cursor = 0) {
    const text = typeof obj?.text === 'string' ? obj.text : '';
    const position = Math.max(0, Math.min(text.length, Number(cursor) || 0));
    return lineRanges(text).find(line => position >= line.start && position <= line.end) || { text: '', start: position, end: position };
  }

  function getTextStyleForRange(obj, start = 0, end = start) {
    if (!obj || !obj.getSelectionStyles) return {};
    const textLength = typeof obj.text === 'string' ? obj.text.length : 0;
    if (end > start) return obj.getSelectionStyles(start, end)[0] || {};
    if (!textLength) return {};
    const probe = Math.max(0, Math.min(textLength - 1, start));
    return obj.getSelectionStyles(probe, probe + 1)[0] || {};
  }

  function selectedLineIndexes(obj, start = obj?.selectionStart, end = obj?.selectionEnd) {
    if (!obj || typeof obj.text !== 'string') return [];
    return lineRanges(obj.text)
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => line.end > start && line.start < end && line.text.trim().length)
      .map(({ index }) => index);
  }

  function listMarkerPattern(kind = 'any') {
    if (kind === 'bullet') return /^\u2022(?:\s|\u00a0)+/;
    if (kind === 'number') return /^\d+\.(?:\s|\u00a0)+/;
    return /^(?:\u2022|\d+\.)(?:\s|\u00a0)+/;
  }

  function textListState(obj) {
    if (!obj || typeof obj.text !== 'string') return 'none';
    const target = getTextTarget();
    const indexes = target.object === obj
      ? selectedLineIndexes(obj, target.start, target.end)
      : selectedLineIndexes(obj);
    if (!indexes.length) return 'none';
    const allLines = obj.text.split('\n');
    const lines = indexes.map(index => allLines[index]).filter(line => line.trim().length);
    if (!lines.length) return 'none';
    if (lines.every(line => listMarkerPattern('bullet').test(line))) return 'bullet';
    if (lines.every(line => listMarkerPattern('number').test(line))) return 'number';
    return 'none';
  }

  function updateListButton(obj) {
    const state = textListState(obj);
    listStyleBtn.dataset.listState = state;
    listStyleBtn.title = state === 'bullet'
      ? '\u76ee\u524d\u662f\u9805\u76ee\u7b26\u865f\uff0c\u9ede\u64ca\u5207\u63db\u6210\u7de8\u865f'
      : (state === 'number' ? '\u76ee\u524d\u662f\u7de8\u865f\uff0c\u9ede\u64ca\u53d6\u6d88\u6e05\u55ae' : '\u5207\u63db\u9805\u76ee\u7b26\u865f / \u7de8\u865f');
    listStyleBtn.classList.toggle('is-active', state !== 'none');
  }

  function updateTextColorButton(obj) {
    if (!textColorBtn || !obj) return;
    const colors = textFillColorsForTarget(obj);
    const icon = textColorBtn.querySelector('.text-color-icon');
    textColorBtn.classList.toggle('is-mixed-color', colors.length > 1);
    icon?.style.setProperty('--text-color-current', colors.length === 1 ? colors[0] : '#ef3829');
    const backgrounds = textFillColorsForTarget(obj, 'textBackgroundColor', 'rgba(0,0,0,0)');
    bgColorBtn?.classList.toggle('is-mixed-color', backgrounds.length > 1);
    bgColorBtn?.querySelector('.text-bg-icon')?.style.setProperty('background-color', backgrounds.length === 1 ? backgrounds[0] : 'rgba(0,0,0,0)');
  }

  function textFillColorsForTarget(obj, property = 'fill', fallback = '#1f282d') {
    if (!obj || !obj.getSelectionStyles) return [normalizeColor(obj?.[property] || fallback)];
    const start = Number(obj.selectionStart) || 0;
    const end = Number(obj.selectionEnd) || start;
    if (start !== end) {
      const colors = new Set();
      const styles = obj.getSelectionStyles(start, end) || [];
      styles.forEach(style => colors.add(normalizeColor(style[property] || obj[property] || fallback)));
      if (!colors.size) colors.add(normalizeColor(obj[property] || fallback));
      return Array.from(colors);
    }
    return [textFillColorAtCursor(obj, start, property, fallback)];
  }

  function textFillColorAtCursor(obj, cursor = 0, property = 'fill', fallback = '#1f282d') {
    const textLength = typeof obj.text === 'string' ? obj.text.length : 0;
    if (!textLength) return normalizeColor(obj[property] || fallback);
    const probe = Math.max(0, Math.min(textLength - 1, cursor - 1));
    const style = obj.getSelectionStyles?.(probe, probe + 1)?.[0] || {};
    return normalizeColor(style[property] || obj[property] || fallback);
  }

  function cycleTextList() {
    const target = getTextTarget();
    if (!target.canvas || !target.object || typeof target.object.text !== 'string' || target.start === target.end) return;
    const state = textListState(target.object);
    const kind = state === 'none' ? 'bullet' : (state === 'bullet' ? 'number' : 'none');
    const selectedIndexes = new Set(selectedLineIndexes(target.object, target.start, target.end));
    const lines = target.object.text.split('\n');
    const nextLines = lines.map((line, index) => {
      if (!selectedIndexes.has(index) || !line.trim()) return line;
      const clean = line.replace(listMarkerPattern(), '');
      if (kind === 'none') return clean;
      const selectedNumber = Array.from(selectedIndexes).filter(item => item <= index).length;
      return kind === 'number' ? `${selectedNumber}.\u00a0${clean}` : `\u2022\u00a0${clean}`;
    });
    target.object.text = nextLines.join('\n');
    if (target.object.initDimensions) target.object.initDimensions();
    fitAutoTextWidth(target.object, target.canvas);
    target.object.dirty = true;
    target.object.selectionStart = target.start;
    target.object.selectionEnd = Math.min(target.object.text.length, target.end + (target.object.text.length - lines.join('\n').length));
    // Native input must use the same text after a toolbar list change;
    // otherwise the next edit replaces the new markers with stale content.
    if (target.object.isEditing && target.object.hiddenTextarea) {
      target.object.hiddenTextarea.value = target.object.text;
      target.object._updateTextarea();
    }
    target.object.setCoords();
    target.canvas.requestRenderAll();
    syncCurrentSlideCanvas();
    updateObjectToolbar(target.object, target.canvas);
  }

  let customPickedColors = [];
  function bindCurrentColorButton(button, target) {
    if (!button) return;
    // Ordinary property buttons describe the selected object. Only cell-style
    // buttons represent a reusable preference; global color history must not
    // repaint these buttons or apply an unrelated object's previous color.
    const open = () => openIro(target, button, null, { forceOpen: true });
    button.addEventListener('mousedown', event => event.preventDefault());
    button.addEventListener('pointerenter', open);
    button.addEventListener('click', event => { event.preventDefault(); open(); });
    button.addEventListener('keydown', event => {
      if (event.key === 'ArrowDown') { event.preventDefault(); open(); }
    });

  }
  function rememberedStyleColor(fallback, type = null) {
    try {
      const color = new window.iro.Color(type ? window.ASMColorPickerPolicy.styleLast(type, fallback) : fallback);
      return color.alpha < 1 ? color.rgbaString : color.hexString;
    } catch { return fallback; }
  }
  function rememberCustomColor(color) {
    window.ASMColorPickerPolicy.remember(color.rgbaString, true);
    refreshLastColorSwatch();
  }

  function restoreColorSwatchPreview() {
    const preview = colorSwatchPreview;
    colorSwatchPreview = null;
    if (!preview) return;
    if (preview.kind === 'structure') {
      if (selectedWidgetId === preview.widgetId) {
        updateSelectedWidget({}, { history: false, persist: false });
      }
      if (preview.binding?.button) setStructureColorButton(preview.binding.button, preview.buttonColor);
      if (preview.icon) {
        if (preview.iconColor) preview.icon.style.setProperty('--style-color', preview.iconColor);
        else preview.icon.style.removeProperty('--style-color');
      }
      return;
    }
    const { canvas, object, properties, styles, inlineBaseStyles } = preview;
    if (!canvas?.getObjects().includes(object)) return;
    object.set(properties);
    object.styles = styles;
    object.asmInlineScriptBaseStyles = inlineBaseStyles;
    object.dirty = true;
    object.setCoords();
    canvas.requestRenderAll();
    if (canvas.getActiveObject() === object) updateObjectToolbar(object, canvas);
  }

  function previewColorSwatch(value) {
    restoreColorSwatchPreview();
    let color;
    try { color = new window.iro.Color(value); } catch { return; }
    const target = activeColorTarget;
    const structureCell = activeStructureStyleCell ? { ...activeStructureStyleCell } : null;
    const binding = structureColorBindings.find(item => item.target === target);
    if (binding) {
      const widgetId = structureCell?.widgetId || selectedWidgetId;
      if (!widgetId || !getWidget(widgetId).widget) return;
      const icon = structureContextMenu
        ?.querySelector(`[data-structure-style-type="${CSS.escape(structureCell?.type || '')}"] .structure-style-icon`) || null;
      colorSwatchPreview = {
        kind: 'structure', target, structureCell, binding, widgetId, icon,
        buttonColor: binding.button?.dataset.color || binding.fallback || '#333333',
        iconColor: icon?.style.getPropertyValue('--style-color') || ''
      };
    } else {
      const canvas = currentFabricCanvas();
      const textTarget = target === 'text' || target === 'text-background' ? getTextTarget() : null;
      const object = textTarget?.object || canvas?.getActiveObject();
      if (!canvas || !object) return;
      const copy = item => item === undefined ? undefined : clone(item);
      colorSwatchPreview = {
        kind: 'fabric', target, structureCell, canvas, object,
        properties: {
          fill: object.fill,
          stroke: object.stroke,
          textBackgroundColor: object.textBackgroundColor,
          width: object.width,
          height: object.height,
          left: object.left,
          top: object.top,
          scaleX: object.scaleX,
          scaleY: object.scaleY
        },
        styles: copy(object.styles) || {},
        inlineBaseStyles: copy(object.asmInlineScriptBaseStyles)
      };
    }
    applyPickedColor(color, target, structureCell, { preview: true });
  }

  function bindColorSwatchPreview(button, value) {
    button.addEventListener('pointerenter', () => previewColorSwatch(value));
    button.addEventListener('pointerleave', restoreColorSwatchPreview);
  }

  function refreshLastColorSwatch() {
    customPickedColors = window.ASMColorPickerPolicy.history();
    const row = document.getElementById('customColorSwatches');
    if (!row) return;
    row.parentElement.hidden = !customPickedColors.length;
    row.replaceChildren();
    customPickedColors.forEach(value => {
      let color;
      try { color = new window.iro.Color(value); } catch { return; }
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'asm-av-swatch';
      button.dataset.customColor = color.rgbaString;
      button.setAttribute('aria-label', `套用自訂顏色 ${color.rgbaString}`);
      button.style.setProperty('--av-swatch-color', color.rgbaString);
      const chip = document.createElement('span'); chip.className = 'asm-av-swatch-chip';
      chip.setAttribute('aria-hidden', 'true'); button.appendChild(chip);
      bindColorSwatchPreview(button, value);
      button.addEventListener('click', () => {
        restoreColorSwatchPreview();
        suppressIroChange = true;
        try { iroPicker.color.set(value); } finally { suppressIroChange = false; }
        applyPickedColor(iroPicker.color); rememberCustomColor(iroPicker.color);
        commitPendingColorHistory();
        if (!structureStylePickerHoverMode) iroPopup.hidden = true;
      });
      row.appendChild(button);
    });
  }

  function applyPickedColor(color, target = activeColorTarget, structureCell = activeStructureStyleCell, { preview = false } = {}) {
    const binding = structureColorBindings.find(item => item.target === target);
    const value = color.rgbaString;
    if (!preview) window.ASMColorPickerPolicy.remember(value);
    if (!preview && binding?.style) window.ASMColorPickerPolicy.rememberStyle(binding.style, value);
    if (binding) {
      const structureColor = color.alpha < 1 ? value : color.hexString;
      setStructureColorButton(binding.button, structureColor);
      structureContextMenu
        ?.querySelector(`[data-structure-style-type="${binding.style}"] .structure-style-icon`)
        ?.style.setProperty('--style-color', structureColor);
      if (binding.style && structureCell?.type === binding.style) {
        const widget = getWidget(structureCell.widgetId).widget;
        if (widget && selectedWidgetId === structureCell.widgetId) {
          updateSelectedStructure({
            cellStyles: patchStructureCellsStyle(
              widget, structureCell.indices || [structureCell.index], structureCell.type, structureColor
            )
          }, { history: false, preserveScale: true, persist: !preview });
        }
      } else {
        updateSelectedStructure({ [binding.field]: structureColor }, { history: false, preserveScale: true, persist: !preview });
      }
      if (!preview) scheduleHistorySnapshot();
      return;
    }
    if (target === 'shape-fill') {
      applyShapeStyle({ fill: value }, { history: false, persist: !preview });
    } else if (target === 'shape-stroke') {
      applyShapeStyle({ stroke: value }, { history: false, persist: !preview });
    } else if (target === 'text') {
      applyTextStyle({ fill: value }, { history: false, persist: !preview });
    } else {
      applyTextStyle({ textBackgroundColor: value }, { history: false, persist: !preview });
    }
    if (!preview) scheduleHistorySnapshot();
  }

  function populateAvColorSwatches() {
    if (!avColorSwatches || avColorSwatches.childElementCount) return;
    Object.entries(window.ASMArrowModel?.COLORS || {}).forEach(([name, value]) => {
      if (!name.startsWith('AV_')) return;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'asm-av-swatch';
      button.dataset.avColor = name;
      button.setAttribute('aria-label', `選擇顏色 ${value}`);
      button.style.setProperty('--av-swatch-color', value);
      const chip = document.createElement('span');
      chip.className = 'asm-av-swatch-chip';
      chip.setAttribute('aria-hidden', 'true');
      button.append(chip);
      bindColorSwatchPreview(button, value);
      button.addEventListener('click', () => {
        restoreColorSwatchPreview();
        const target = activeColorTarget;
        const structureCell = activeStructureStyleCell
          ? { ...activeStructureStyleCell } : null;
        suppressIroChange = true;
        try {
          iroPicker?.color.set(value);
        } finally {
          suppressIroChange = false;
        }
        if (iroPicker?.color) applyPickedColor(iroPicker.color, target, structureCell);
        commitPendingColorHistory();
        if (!structureStylePickerHoverMode) iroPopup.hidden = true;
      });
      avColorSwatches.appendChild(button);
    });
  }

  function cancelStructureStylePickerClose() {
    clearTimeout(structureStylePickerCloseTimer);
    structureStylePickerCloseTimer = null;
  }

  function closeStructureStyleHoverPicker() {
    cancelStructureStylePickerClose();
    if (!structureStylePickerHoverMode) return;
    restoreColorSwatchPreview();
    structureStylePickerHoverMode = false;
    structureStylePickerPointerActive = false;
    iroPopup.hidden = true;
    commitPendingColorHistory();
  }

  function activeStructureStylePickerButton() {
    if (!activeStructureStyleCell) return null;
    return structureContextMenu?.querySelector(
      `[data-structure-style-type="${CSS.escape(activeStructureStyleCell.type)}"]`
    ) || null;
  }

  function scheduleStructureStylePickerClose(delay = 180) {
    if (!structureStylePickerHoverMode || structureStylePickerPointerActive) return;
    cancelStructureStylePickerClose();
    structureStylePickerCloseTimer = setTimeout(() => {
      if (iroPopup.querySelector('.asm-eyedropper-button[aria-busy="true"]')) return;
      const activeButton = activeStructureStylePickerButton();
      if (iroPopup.matches(':hover') || activeButton?.matches(':hover')) return;
      closeStructureStyleHoverPicker();
    }, delay);
  }

  function openIro(target, anchorOverride = null, structureCell = null, options = {}) {
    restoreColorSwatchPreview();
    const structureBinding = structureColorBindings.find(binding => binding.target === target);
    const requestedCell = structureBinding?.style ? structureCell : null;
    const sameStructureCell = (!requestedCell && !activeStructureStyleCell)
      || (requestedCell && activeStructureStyleCell
        && requestedCell.widgetId === activeStructureStyleCell.widgetId
        && requestedCell.index === activeStructureStyleCell.index
        && requestedCell.type === activeStructureStyleCell.type);
    const shouldClose = !options.forceOpen && !iroPopup.hidden && activeColorTarget === target && sameStructureCell;
    activeColorTarget = target;
    activeStructureStyleCell = requestedCell;
    structureStylePickerHoverMode = options.hoverMode === true;
    cancelStructureStylePickerClose();
    iroPopup.hidden = shouldClose;
    if (iroPopup.hidden) {
      commitPendingColorHistory();
      return;
    }
    populateAvColorSwatches();
    refreshLastColorSwatch();
    if (!iroPicker) {
      ASMColorEyedropper.install(iroPopup, () => {
        const target = activeColorTarget, object = currentFabricCanvas()?.getActiveObject(), widget = selectedWidgetId;
        const cell = JSON.stringify(activeStructureStyleCell);
        const selection = textSelection ? { ...textSelection } : null;
        return value => {
          if (activeColorTarget !== target || currentFabricCanvas()?.getActiveObject() !== object
            || selectedWidgetId !== widget || JSON.stringify(activeStructureStyleCell) !== cell) return;
          textSelection = selection;
          iroPicker.color.set(value);
          rememberCustomColor(iroPicker.color); populateAvColorSwatches(); commitPendingColorHistory();
        };
      });
      iroPicker = new window.iro.ColorPicker('#iroPicker', {
        width: 150,
        color: 'rgba(31, 40, 45, 1)',
        borderWidth: 1,
        borderColor: '#e0e0e0',
        layout: [
          { component: window.iro.ui.Box },
          { component: window.iro.ui.Slider, options: { sliderType: 'hue', sliderHeight: 20, handleRadius: 8 } },
          { component: window.iro.ui.Slider, options: { sliderType: 'alpha', sliderHeight: 20, handleRadius: 8 } }
        ]
      });
      iroPicker.on('color:change', color => {
        if (suppressIroChange) return;
        applyPickedColor(color);
      });
      iroPicker.on('input:end', () => {
        rememberCustomColor(iroPicker.color);
        commitPendingColorHistory();
        requestAnimationFrame(() => {
          if (selectedWidgetId && structureColorBindings.some(item => item.target === activeColorTarget)) {
            iroPopup.hidden = false;
          }
        });
      });
    }
    const canvas = currentFabricCanvas();
    const active = canvas && canvas.getActiveObject();
    const style = active && isTextObject(active) ? getTextSelectionStyle(active) : {};
    const selectedStructure = selectedWidgetId ? getWidget(selectedWidgetId).widget : null;
    const current = structureBinding
      ? (structureBinding.style && activeStructureStyleCell
        ? structureCellStyleColor(
          selectedStructure,
          activeStructureStyleCell.index,
          activeStructureStyleCell.type,
          structureBinding
        )
        : (structureBinding.button?.dataset.color || selectedStructure?.[structureBinding.field] || structureBinding.fallback || '#333333'))
      : activeColorTarget === 'shape-fill'
      ? (active?.fill || 'rgba(238, 231, 251, 1)')
      : activeColorTarget === 'shape-stroke'
        ? (active?.stroke || 'rgba(135, 91, 199, 1)')
      : activeColorTarget === 'text'
        ? (style.fill || active?.fill || 'rgba(31, 40, 45, 1)')
        : (style.textBackgroundColor || active?.textBackgroundColor || 'rgba(0, 0, 0, 0)');
    suppressIroChange = true;
    try {
      try { iroPicker.color.set(normalizeColor(structureBinding?.style ? window.ASMColorPickerPolicy.styleLast(structureBinding.style, current) : current)); }
      catch { refreshLastColorSwatch(); iroPicker.color.set(normalizeColor(current)); }
    } finally {
      suppressIroChange = false;
    }
    const anchor = anchorOverride || structureBinding?.button
      || (activeColorTarget === 'shape-fill'
        ? shapeColorBtn
        : activeColorTarget === 'shape-stroke'
          ? shapeStrokeBtn
          : activeColorTarget === 'text'
            ? textColorBtn
            : bgColorBtn);
    if (anchor) {
      const rect = anchor.getBoundingClientRect();
      const popupWidth = iroPopup.getBoundingClientRect().width;
      const popupHeight = iroPopup.getBoundingClientRect().height;
      let left = Math.max(8, Math.min(rect.left, window.innerWidth - popupWidth - 8));
      const below = rect.bottom + 8;
      const above = rect.top - popupHeight - 8;
      const preferredTop = below + popupHeight <= window.innerHeight - 8 || above < 8 ? below : above;
      const top = Math.max(8, Math.min(preferredTop, window.innerHeight - popupHeight - 8));
      const overlapsAnchor = left < rect.right && left + popupWidth > rect.left
        && top < rect.bottom && top + popupHeight > rect.top;
      if (overlapsAnchor) {
        const right = rect.right + 8;
        const leftSide = rect.left - popupWidth - 8;
        if (right + popupWidth <= window.innerWidth - 8) left = right;
        else if (leftSide >= 8) left = leftSide;
      }
      if (anchor.closest('#shapeEditorControls')) {
        const sidebarRight = editorChrome.getBoundingClientRect().right;
        left = Math.max(8, Math.min(sidebarRight + 8, window.innerWidth - popupWidth - 8));
      }
      iroPopup.style.left = `${left}px`;
      iroPopup.style.top = `${top}px`;
    }
  }

  function normalizeColor(value) {
    if (typeof value !== 'string') return '#1f282d';
    if (value.startsWith('rgba') || value.startsWith('rgb')) return value;
    if (!value.startsWith('#')) return '#1f282d';
    if (value.length === 4) {
      return `#${value[1]}${value[1]}${value[2]}${value[2]}${value[3]}${value[3]}`;
    }
    return value.slice(0, 7);
  }

  function getSlideById(slideId) {
    const pos = slidePositions.get(slideId);
    return pos && deck.groups[pos.h]?.slides[pos.v];
  }

  function algorithmCameraSurface(frame, slideId) {
    // 編輯動畫頁與投影片編輯畫面是同一個畫布，手動平移縮放共用同一份；放映另存一份。
    const view = frame === editingAlgorithmFrame || document.body.classList.contains('asm-edit-mode')
      ? 'slide-editor' : 'presentation';
    return `${DRAFT_KEY}:${slideId}:${view}`;
  }

  async function sendAlgorithmAnimationToFrame(frame, slide, preparedAnimation = null) {
    if (!frame?.contentWindow || !slide || slide.kind !== 'algorithm-animation') return;
    const animation = preparedAnimation || slide.animation;
    const targetWindow = frame.contentWindow;
    let materialized;
    try { materialized = await traceStore.materializeAnimation(animation); }
    catch (error) {
      frame.classList.remove('is-loading');
      if (frame === editingAlgorithmFrame) {
        setAlgorithmEditorStatus(`動畫載入失敗：${error.message}`);
        // Missing immutable results must still allow editing the saved source and RUN.
        const { traceRef, traceView, traceDocument, ...source } = animation;
        frame.contentWindow.postMessage({ type: 'asm-load-animation', editorSessionKey: slide.id, cameraSurface: algorithmCameraSurface(frame, slide.id),
          animation: normalizeAlgorithmAnimation(source) }, window.location.origin);
      }
      const placeholder = frame.closest('section.asm-slide')?.querySelector('.algorithm-slide-placeholder');
      if (placeholder) {
        placeholder.hidden = false;
        placeholder.querySelector('span').textContent = `動畫載入失敗：${error.message}`;
        let retry = placeholder.querySelector('.trace-refresh-retry');
        if (!retry) {
          retry = document.createElement('button'); retry.className = 'trace-refresh-retry'; retry.textContent = '重試更新動畫';
          retry.addEventListener('click', async () => {
            retry.disabled = true;
            traceStore.retry(slide.animation);
            try { await sendAlgorithmAnimationToFrame(frame, slide); }
            finally { retry.disabled = false; }
          });
          placeholder.appendChild(retry);
        }
      }
      frame.dataset.traceLoadFailed = 'true';
      return;
    }
    if (!frame.isConnected || frame.contentWindow !== targetWindow
      || (slide.animation !== animation && !preparedAnimation)) return;
    if (!preparedAnimation && (materialized.code !== slide.animation.code || materialized.input !== slide.animation.input)) return;
    delete frame.dataset.traceLoadFailed;
    const placeholder = frame.closest('section.asm-slide')?.querySelector('.algorithm-slide-placeholder');
    if (placeholder) placeholder.hidden = true;
    frame.contentWindow.postMessage({
      type: 'asm-load-animation',
      editorSessionKey: slide.id, cameraSurface: algorithmCameraSurface(frame, slide.id),
      animation: normalizeAlgorithmAnimation(materialized)
    }, window.location.origin);
  }

  function algorithmFrameIsCurrent(frame) {
    const section = frame?.closest?.('section.asm-slide');
    if (!section) return false;
    if (revealReady && reveal?.getCurrentSlide) return reveal.getCurrentSlide() === section;
    const position = slidePositions.get(frame.dataset.slideId);
    return Boolean(position && position.h === currentH && position.v === currentV);
  }

  function sendAlgorithmFrameVisibility(frame, visible = algorithmFrameIsCurrent(frame)) {
    if (!frame?.contentWindow || frame.hidden || !frame.getAttribute('src')?.includes('asmEmbed=runtime')) return;
    frame.contentWindow.postMessage({
      type: 'asm-runtime-visibility',
      visible: visible === true,
      cameraSurface: algorithmCameraSurface(frame, frame.dataset.slideId),
      // The embedded runtime is the slide's presentation surface even while
      // the outer slide editor sidebar is visible. Only asmEmbed=editor is the
      // algorithm-animation editor and must stay independent of this camera.
      presentationMode: true,
      cameraEditable: sharedAccess !== 'view'
    }, window.location.origin);
  }

  function syncAlgorithmFrameVisibility() {
    document.querySelectorAll('.algorithm-slide-frame').forEach(frame => {
      const slide = getSlideById(frame.dataset.slideId);
      if (slide && algorithmFrameIsCurrent(frame) && !frame.hidden) {
        frame.dataset.lastActivated = String(performance.now());
        const placeholder = frame.closest('section.asm-slide')?.querySelector('.algorithm-slide-placeholder');
        if (frame.dataset.traceLoadFailed === 'true') {
          delete frame.dataset.traceLoadFailed;
          void sendAlgorithmAnimationToFrame(frame, slide);
        }
        if (!frame.getAttribute('src')?.includes('asmEmbed=runtime')) {
          frame.classList.add('is-loading');
          frame.src = 'algorithm.html?asmEmbed=runtime&v=trace-runtime-147';
        }
        if (placeholder) placeholder.hidden = true;
      }
      sendAlgorithmFrameVisibility(frame);
    });
    // Keep the active player and one recent player; visiting a long deck must
    // not leave every previously viewed runtime and full Trace resident.
    Array.from(document.querySelectorAll('.algorithm-slide-frame'))
      .filter(frame => frame.getAttribute('src')?.includes('asmEmbed=runtime'))
      .sort((a, b) => Number(b.dataset.lastActivated || 0) - Number(a.dataset.lastActivated || 0))
      .slice(2).forEach(frame => { frame.src = 'about:blank'; frame.classList.add('is-loading'); });
  }

  function refreshAlgorithmSlideInPlace(slide) {
    if (!slide || slide.kind !== 'algorithm-animation') return;
    // 動畫物件可能被整個換掉（載入時依序重建），側欄的狀態與輸入跟著更新。
    if (slide === getSlide()) updateAlgorithmEditButton();
    const section = document.querySelector(`section.asm-slide[data-slide-id="${slide.id}"]`);
    const frame = section?.querySelector('.algorithm-slide-frame');
    const placeholder = section?.querySelector('.algorithm-slide-placeholder');
    if (!frame || !placeholder) return;

    const animation = slide.animation || normalizeAlgorithmAnimation();
    const hasAnimation = !!animation.scriptContent || !!animation.traceRef || !!animation.traceDocument?.frames?.length;
    frame.hidden = !hasAnimation;
    placeholder.hidden = hasAnimation;

    if (!hasAnimation) {
      frame.classList.remove('is-loading');
      if (frame.getAttribute('src') !== 'about:blank') frame.src = 'about:blank';
      const message = animation.rebuildError
        ? '原始資料已匯入，請編輯程式並 RUN'
        : animation.rebuild ? '正在建立動畫，投影片其他內容可先瀏覽'
          : '點選左側橘色按鈕輸入程式碼並編譯';
      const label = placeholder.querySelector('span');
      if (label) label.textContent = message;
      return;
    }

    frame.classList.add('is-loading');
    if (!algorithmFrameIsCurrent(frame)) return;
    const runtimeUrl = 'algorithm.html?asmEmbed=runtime&v=trace-runtime-147';
    if (!frame.getAttribute('src')?.includes('asmEmbed=runtime')) {
      frame.src = runtimeUrl;
      return;
    }

    // Preserve the current iframe and canvas. Replacing only its payload avoids
    // rebuilding the whole deck and prevents old/new animation layers from
    // briefly being visible at the same time.
    sendAlgorithmAnimationToFrame(frame, slide, animation);
    sendAlgorithmFrameVisibility(frame);
    if (reveal) reveal.layout();
  }

  // -----------------------------------------------------------------------------
  // 演算法 iframe 通訊
  // 以 slideId 與 frame 來源核對訊息，把編輯結果與可見性送到正確的嵌入頁，避免背景 iframe 搶走狀態。
  // -----------------------------------------------------------------------------
  // 畫布 RUN：重新產生這張投影片的動畫。成功後換上新動畫（從第 0 幀開始），
  // 失敗時保留原動畫，並把錯誤摘要交給 iframe 顯示在畫布上方。
  async function runSlideAnimation(frame, slide) {
    if (runningSlideAnimations.has(slide.id)) return;
    const ranCode = slide.animation?.code;
    const ranInput = slide.animation?.input;
    runningSlideAnimations.add(slide.id);
    setSlideRunState(slide, 'running');
    const runFrame = frame?.isConnected ? frame : algorithmFrameForSlide(slide) || editingAlgorithmFrame;
    runFrame?.contentWindow?.postMessage({ type: 'asm-runtime-run-state', state: 'running' }, window.location.origin);
    try {
      await rebuildSlideAnimation(slide.animation);
      if (getSlideById(slide.id) !== slide) return;
      if (slide.animation?.code !== ranCode || slide.animation?.input !== ranInput) {
        // 執行期間又被修改：結果不套用（rebuildSlideAnimation 不覆寫較新的修改），稍後以最新內容重跑。
        slideRunStates.set(slide.id, { state: 'stale' });
        pendingSlideReruns.add(slide.id);
        return;
      }
      slideRunStates.delete(slide.id);
      if (slide.animation) delete slide.animation.rebuildError;
      const target = frame?.isConnected ? frame : algorithmFrameForSlide(slide);
      if (target?.contentWindow) {
        await sendAlgorithmAnimationToFrame(target, slide);
        sendAlgorithmFrameVisibility(target);
      } else {
        refreshAlgorithmSlideInPlace(slide);
      }
    } catch (error) {
      slideRunStates.set(slide.id, { state: 'error', message: error?.message || String(error) });
    } finally {
      runningSlideAnimations.delete(slide.id);
      renderAlgorithmRunState(slide);
      runFrame?.contentWindow?.postMessage({ type: 'asm-runtime-run-state', state: 'done' }, window.location.origin);
    }
  }

  async function handleAlgorithmEmbedMessage(event) {
    if (event.origin !== window.location.origin || !event.data) return;
    if (event.data.type === 'asm-export-animation-snapshot'
      && event.source === pendingAlgorithmExportSnapshot?.source
      && event.data.requestId === pendingAlgorithmExportSnapshot.requestId) {
      pendingAlgorithmExportSnapshot.resolve(event.data.animation);
      return;
    }
    if (event.data.type === 'asm-animation-applied') {
      if (event.data.mode === 'runtime') {
        const runtimeFrame = Array.from(document.querySelectorAll('.algorithm-slide-frame'))
          .find(frame => frame.contentWindow === event.source);
        const slide = runtimeFrame ? getSlideById(runtimeFrame.dataset.slideId) : null;
        if (!slide?.animation?.traceRef && !slide?.animation?.traceDocument?.frames?.length) {
          runtimeFrame?.classList.remove('is-loading');
        } else {
          sendAlgorithmFrameVisibility(runtimeFrame);
        }
        try { runtimeFrame?.contentWindow?.ASMAnimationNarration?.setRate(normalizeTtsSettings(deck.ttsSettings).rate); } catch {}
      }
      return;
    }
    if (event.data.type === 'asm-animation-geometry-ready' && event.data.mode === 'runtime') {
      const runtimeFrame = Array.from(document.querySelectorAll('.algorithm-slide-frame'))
        .find(frame => frame.contentWindow === event.source);
      if (runtimeFrame && algorithmFrameIsCurrent(runtimeFrame)) {
        runtimeFrame.classList.remove('is-loading');
      }
      return;
    }
    if (event.data.type === 'asm-embed-playback' || event.data.type === 'asm-embed-tts-rate') {
      const runtimeFrame = Array.from(document.querySelectorAll('.algorithm-slide-frame'))
        .find(frame => frame.contentWindow === event.source);
      if (!runtimeFrame) return;
      if (event.data.type === 'asm-embed-playback') {
        handleAnimationPlayback(runtimeFrame, event.data);
        return;
      }
      // 動畫裡拉了語速：投影片的語速跟著改，其他動畫也同步。
      const rate = Math.round((Number(event.data.rate) || 1) * 10) / 10;
      if (ttsRateInput && rate !== normalizeTtsSettings(deck.ttsSettings).rate) {
        ttsRateInput.value = String(rate);
        updateTtsSettingsFromControls({ history: true });
      }
      return;
    }
    if (event.data.type === 'asm-embed-ready') {
      const runtimeFrame = Array.from(document.querySelectorAll('.algorithm-slide-frame'))
        .find(frame => frame.contentWindow === event.source);
      if (runtimeFrame) {
        sendAlgorithmAnimationToFrame(runtimeFrame, getSlideById(runtimeFrame.dataset.slideId));
        sendAlgorithmFrameVisibility(runtimeFrame);
      }
      return;
    }
    if (!editingAlgorithmFrame || event.source !== editingAlgorithmFrame.contentWindow) return;
    const slide = getSlideById(editingAlgorithmSlideId);
    if (!slide || slide.kind !== 'algorithm-animation') return;
    if (event.data.type === 'asm-animation-compiled') {
      setAlgorithmEditorStatus('動畫已更新');
      return;
    }
    if (event.data.type === 'asm-embed-run-state') {
      if (event.data.state === 'running') {
        slideRunStates.set(slide.id, { state: 'running' });
        setAlgorithmEditorStatus('執行中…');
      } else if (event.data.ok) {
        slideRunStates.delete(slide.id);
        if (slide.animation) delete slide.animation.rebuildError;
        setAlgorithmEditorStatus('動畫已更新');
      } else {
        slideRunStates.set(slide.id, { state: 'error', message: event.data.message || '執行失敗' });
        setAlgorithmEditorStatus('執行失敗，詳見「輸出」與「除錯記錄」');
      }
      renderAlgorithmRunState(slide);
      return;
    }
    if (event.data.type === 'asm-embed-input-changed') {
      // 編輯頁裡改了輸入：投影片資料與編輯欄的輸入框保持同一份。
      slide.animation ||= normalizeAlgorithmAnimation();
      slide.animation.input = String(event.data.input ?? '');
      if (algorithmSlideInput) algorithmSlideInput.value = slide.animation.input;
      setAlgorithmEditorStatus('尚未更新：輸入已修改');
      return;
    }
    if (event.data.type === 'asm-save-animation') pendingAlgorithmEditorSave?.(event.data.animation);
  }

  // -----------------------------------------------------------------------------
  // 編輯動畫：同一個畫布展開成完整頁面
  // 投影片上的 runtime iframe 以 moveBefore 搬進全螢幕頁面（不重新載入），切換成 editor 模式；
  // 過場只改 transform／clip-path：第一幀與投影片上的畫布重疊，接著畫布往右放大、左側編輯區
  // 一起靠過來。返回時反向播放、存回投影片並把 iframe 搬回原位；改過但沒 RUN 就在背景重新執行。
  // -----------------------------------------------------------------------------
  const algorithmEditorPage = document.getElementById('algorithmEditorPage');
  const algorithmEditorStage = document.getElementById('algorithmEditorStage');
  const algorithmEditorBackBtn = document.getElementById('algorithmEditorBackBtn');
  const algorithmEditorTitle = document.getElementById('algorithmEditorTitle');
  const ALGORITHM_EDITOR_TRANSITION_MS = 720;
  const ALGORITHM_EDITOR_EASING = 'cubic-bezier(.22, 1, .36, 1)';

  function setAlgorithmEditorStatus(text) {
    const status = document.getElementById('algorithmEditorStatus');
    if (status) status.textContent = text || '';
  }

  function prefersReducedMotion() {
    return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
  }

  function moveFramePreservingState(parent, frame, before = null) {
    if (typeof parent.moveBefore === 'function') {
      try { parent.moveBefore(frame, before); return true; } catch {}
    }
    parent.insertBefore(frame, before);
    return false;
  }

  function waitForFrameMessage(frame, type, timeoutMs) {
    return new Promise(resolve => {
      const done = data => { clearTimeout(timer); window.removeEventListener('message', listener); resolve(data); };
      const listener = event => {
        if (event.origin === window.location.origin && event.source === frame.contentWindow
          && event.data?.type === type) done(event.data);
      };
      const timer = setTimeout(() => done(null), timeoutMs);
      window.addEventListener('message', listener);
    });
  }

  async function setFrameEmbedMode(frame, mode, slideId) {
    const reply = waitForFrameMessage(frame, 'asm-embed-mode-changed', 2000);
    frame.contentWindow?.postMessage({ type: 'asm-embed-set-mode', mode,
      cameraSurface: algorithmCameraSurface(frame, slideId) }, window.location.origin);
    return reply;
  }

  // 父頁只負責背景淡入與標題列滑入；畫布移動、左側展開、分頁落下在 iframe 內播放（組裝式過場）。
  function playAlgorithmEditorChrome(direction) {
    const opening = direction === 'open';
    const options = { duration: ALGORITHM_EDITOR_TRANSITION_MS, easing: ALGORITHM_EDITOR_EASING, fill: 'both' };
    const backdrop = algorithmEditorPage.querySelector('.algorithm-editor-backdrop');
    const bar = algorithmEditorPage.querySelector('.algorithm-editor-bar');
    const animations = [
      backdrop.animate(opening ? [{ opacity: 0 }, { opacity: 1 }] : [{ opacity: 1 }, { opacity: 0 }], options),
      bar.animate(opening
        ? [{ transform: 'translateY(-100%)', opacity: 0 }, { transform: 'translateY(0)', opacity: 1 }]
        : [{ transform: 'translateY(0)', opacity: 1 }, { transform: 'translateY(-100%)', opacity: 0 }], options)
    ];
    return { animations, finished: Promise.all(animations.map(animation => animation.finished.catch(() => {}))) };
  }

  // 投影片上的畫布位置，換算成全螢幕頁面中 iframe 的座標。
  function rectInEditorStage(rect) {
    const stage = algorithmEditorStage.getBoundingClientRect();
    return { left: rect.left - stage.left, top: rect.top - stage.top, width: rect.width, height: rect.height };
  }

  // iframe 回到投影片後的位置：以打開時 iframe 與容器的相對位置，套到容器現在的位置與縮放。
  function algorithmFrameHomeRect(home) {
    const parent = home.parent.getBoundingClientRect();
    const { frameRect, parentRect } = home;
    if (!frameRect || !(parentRect?.width > 0)) return parent;
    const ratio = parent.width / parentRect.width;
    return {
      left: parent.left + (frameRect.left - parentRect.left) * ratio,
      top: parent.top + (frameRect.top - parentRect.top) * ratio,
      width: frameRect.width * ratio,
      height: frameRect.height * ratio
    };
  }

  function algorithmSlideLabel(slideId) {
    const position = slidePositions.get(slideId);
    if (!position) return '編輯動畫';
    const group = deck.groups[position.h];
    const number = group?.slides.length > 1 ? `${position.h + 1}-${position.v + 1}` : `${position.h + 1}`;
    return `編輯動畫・第 ${number} 張投影片`;
  }

  async function openAlgorithmEditor(slideId) {
    const slide = getSlideById(slideId);
    if (!algorithmEditorPage || !algorithmEditorStage || algorithmEditorBusy || editingAlgorithmFrame
      || !slide || slide.kind !== 'algorithm-animation') return;
    const frame = algorithmFrameForSlide(slide);
    if (!frame) return;
    algorithmEditorBusy = true;
    try {
      const loaded = frame.getAttribute('src')?.includes('asmEmbed=runtime') && !frame.hidden
        && !frame.classList.contains('is-loading');
      const slideRect = frame.getBoundingClientRect();
      const animate = loaded && slideRect.width > 40 && !prefersReducedMotion();
      if (animate) {
        // 搬動前先讓 iframe 記下投影片上的取景，過場的起點才會和投影片上看到的完全一致。
        const captured = waitForFrameMessage(frame, 'asm-embed-runtime-captured', 500);
        frame.contentWindow?.postMessage({ type: 'asm-embed-capture-runtime' }, window.location.origin);
        await captured;
      }
      editingAlgorithmFrameHome = { parent: frame.parentNode, next: frame.nextSibling, hidden: frame.hidden,
        frameRect: slideRect, parentRect: frame.parentNode?.getBoundingClientRect?.() || null };
      editingAlgorithmSlideId = slideId;
      editingAlgorithmFrame = frame;
      if (algorithmEditorTitle) algorithmEditorTitle.textContent = algorithmSlideLabel(slideId);
      setAlgorithmEditorStatus(loaded ? '' : '正在準備編輯器…');
      algorithmEditorPage.hidden = false;
      document.body.classList.add('asm-algorithm-editor-open');
      frame.hidden = false;
      const kept = moveFramePreservingState(algorithmEditorStage, frame, null);
      if (!loaded || !kept) {
        // 尚未載入（或瀏覽器不支援 moveBefore 而重新載入）：等嵌入頁就緒，再送入動畫。
        const ready = waitForFrameMessage(frame, 'asm-embed-ready', 20000);
        if (!frame.getAttribute('src')?.includes('asmEmbed=runtime')) {
          frame.src = 'algorithm.html?asmEmbed=runtime&v=trace-runtime-147' + (isLocalCopy() ? '&localOnly=1' : '');
        }
        await ready;
        await sendAlgorithmAnimationToFrame(frame, slide);
      }
      frame.classList.remove('is-loading');
      const assembleFrom = animate && kept ? rectInEditorStage(slideRect) : null;
      const chrome = assembleFrom ? playAlgorithmEditorChrome('open') : null;
      const reply = waitForFrameMessage(frame, 'asm-embed-mode-changed', 3000);
      frame.contentWindow?.postMessage({ type: 'asm-embed-set-mode', mode: 'editor', editorSessionKey: slideId,
        cameraSurface: algorithmCameraSurface(frame, slideId), assembleFrom }, window.location.origin);
      await reply;
      if (chrome) {
        await chrome.finished;
        chrome.animations.forEach(animation => animation.cancel());
      }
      setAlgorithmEditorStatus(slideRunState(slide).state === 'stale' ? '尚未更新：輸入已修改' : '');
      algorithmEditorBackBtn?.focus({ preventScroll: true });
    } finally {
      algorithmEditorBusy = false;
    }
  }

  function requestAlgorithmEditorSnapshot(frame) {
    return new Promise(resolve => {
      const timer = setTimeout(() => { pendingAlgorithmEditorSave = null; resolve(null); }, 10000);
      pendingAlgorithmEditorSave = animation => {
        clearTimeout(timer);
        pendingAlgorithmEditorSave = null;
        resolve(animation || null);
      };
      frame.contentWindow?.postMessage({ type: 'asm-request-save-animation' }, window.location.origin);
    });
  }

  // 存回投影片；回傳這次是否需要在背景重新執行（程式或輸入改過、但編輯頁裡沒有 RUN 成最新）。
  async function applyAlgorithmEditorSnapshot(slide, snapshot) {
    const animation = normalizeAlgorithmAnimation(snapshot);
    const before = slide.animation || {};
    const fresh = Boolean(animation.traceDocument?.frames?.length)
      && window.ASMTraceProvenance?.status?.(animation.traceDocument, animation.code, animation.input)?.kind === 'current';
    const changed = animation.code !== before.code || animation.input !== before.input;
    const detached = await traceStore.detachDeck({ groups: [{ slides: [{ animation }] }] }, { upload: canSaveRemoteDeck() });
    if (getSlideById(slide.id) !== slide) return false;
    slide.animation = detached.groups[0].slides[0].animation;
    saveDeck();
    return !fresh && (changed || slideRunState(slide).state === 'stale');
  }

  async function closeAlgorithmEditor() {
    const frame = editingAlgorithmFrame;
    if (!frame || algorithmEditorBusy) return;
    algorithmEditorBusy = true;
    const slide = getSlideById(editingAlgorithmSlideId);
    let rerun = false;
    try {
      setAlgorithmEditorStatus('正在存回投影片…');
      const snapshot = await requestAlgorithmEditorSnapshot(frame);
      if (snapshot && slide) {
        try { rerun = await applyAlgorithmEditorSnapshot(slide, snapshot); }
        catch (error) {
          setAlgorithmEditorStatus(`存回投影片失敗：${error.message}`);
          return;
        }
      }
      const home = editingAlgorithmFrameHome;
      const homeRect = home?.parent?.isConnected ? algorithmFrameHomeRect(home) : null;
      const animate = Boolean(homeRect && homeRect.width > 40) && !prefersReducedMotion();
      let chrome = null;
      if (animate) {
        // 反向組裝：左側收回左邊、分頁往上收、畫布縮回投影片上原本的位置與大小。
        chrome = playAlgorithmEditorChrome('close');
        const done = waitForFrameMessage(frame, 'asm-embed-disassembled', 3000);
        frame.contentWindow?.postMessage({ type: 'asm-embed-disassemble', to: rectInEditorStage(homeRect) },
          window.location.origin);
        await Promise.all([done, chrome.finished]);
      }
      // 搬回投影片後才切回 runtime，讓畫布在投影片的實際大小重新取景（不會沿用展開時的縮放）。
      // 搬動、關閉編輯頁與切換版面在同一個工作內完成（同源直接呼叫 iframe），中間不會畫出任何一幀，
      // 所以不必先把畫布藏起來：過場最後一幀之後緊接的就是投影片版面的畫面，不會閃一下。
      let kept = false;
      if (home?.parent?.isConnected) {
        kept = moveFramePreservingState(home.parent, frame, home.next?.parentNode === home.parent ? home.next : null);
      } else {
        frame.remove();
      }
      algorithmEditorPage.hidden = true;
      chrome?.animations.forEach(animation => animation.cancel());
      document.body.classList.remove('asm-algorithm-editor-open');
      editingAlgorithmFrame = null;
      editingAlgorithmFrameHome = null;
      editingAlgorithmSlideId = null;
      setAlgorithmEditorStatus('');
      if (frame.isConnected) {
        let bridge = null;
        try { bridge = kept ? frame.contentWindow?.ASMEmbedBridge : null; } catch (_) { bridge = null; }
        if (bridge?.switchToRuntimeNow) {
          bridge.switchToRuntimeNow(algorithmCameraSurface(frame, slide?.id));
          sendAlgorithmFrameVisibility(frame);
        } else {
          // 退路（iframe 被重新載入等）：先藏起來，等投影片版面排好、格子數字補完再顯示。
          frame.style.opacity = '0';
          await setFrameEmbedMode(frame, 'runtime', slide?.id);
          const geometry = waitForFrameMessage(frame, 'asm-animation-geometry-ready', 600);
          sendAlgorithmFrameVisibility(frame);
          if (algorithmFrameIsCurrent(frame)) await geometry;
        }
      }
      frame.style.opacity = '';
      updateAlgorithmEditButton();
      if (slide && rerun) {
        setSlideRunState(slide, 'stale');
        requestSlideRun(slide);
      }
    } finally {
      algorithmEditorBusy = false;
    }
  }

  // -----------------------------------------------------------------------------
  // YouTube 影片 widget
  // 編輯模式只顯示海報；播放時才建立 youtube-nocookie iframe，換頁／總覽暫停或卸載，
  // 播放開始時暫停 TTS，並把焦點拉回投影片讓方向鍵持續可用。
  // -----------------------------------------------------------------------------
  const VIDEO_SANDBOX = 'allow-scripts allow-same-origin allow-presentation allow-popups allow-popups-to-escape-sandbox';
  const VIDEO_ALLOW = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
  const VIDEO_READY_TIMEOUT_MS = 8000;
  const VIDEO_ERROR_MESSAGES = {
    invalid: '影片資料無效，請重新貼上 YouTube 網址',
    offline: '無法載入影片（離線或 YouTube 被封鎖）',
    timeout: '仍在連線 YouTube，若無法播放可改在 YouTube 開啟',
    'error-2': '影片參數無效',
    'error-5': '瀏覽器無法播放此影片',
    'error-100': '找不到影片，可能已移除或設為私人',
    'error-101': '影片擁有者不允許嵌入播放',
    'error-150': '影片擁有者不允許嵌入播放',
    'error-153': 'YouTube 播放器設定錯誤，請改在 YouTube 開啟'
  };
  let videoVisitToken = 0;

  function videoPaintKey(widget) {
    return JSON.stringify([widget.videoId, widget.startSeconds, widget.endSeconds, widget.muted, widget.title]);
  }

  // Generic widget refreshes (layout, LaTeX autosize, history restore) must not
  // tear down a playing iframe; repaint only when what the facade shows changed.
  function paintVideoWidgetIfChanged(el, widget) {
    const content = el.querySelector('.video-content');
    if (content && content.dataset.paintKey === videoPaintKey(widget)) {
      positionWidgetContent(el, widget);
      return;
    }
    const frame = el.querySelector('iframe.slide-video-frame');
    if (frame) deactivateVideoFrame(frame);
    paintWidgetElement(el, widget);
    updateVideoDiagnostics();
  }

  function paintVideoFacade(el, widget) {
    const video = window.ASMSlideVideo;
    const content = document.createElement('div');
    content.className = 'widget-content video-content';
    content.dataset.videoId = widget.videoId || '';
    content.dataset.paintKey = videoPaintKey(widget);
    const poster = document.createElement('img');
    poster.className = 'video-poster';
    poster.alt = '';
    poster.draggable = false;
    poster.decoding = 'async';
    const play = document.createElement('button');
    play.type = 'button';
    play.className = 'video-play-button';
    play.tabIndex = -1;
    play.setAttribute('aria-label', `播放影片${widget.title ? `：${widget.title}` : ''}`);
    play.innerHTML = '<svg viewBox="0 0 48 48" aria-hidden="true"><circle cx="24" cy="24" r="23"></circle><path d="M19 14.5v19L34 24z"></path></svg>';
    const caption = document.createElement('div');
    caption.className = 'video-caption';
    const start = video.formatTime(widget.startSeconds);
    caption.textContent = [widget.title, start ? `從 ${start} 開始` : ''].filter(Boolean).join(' · ');
    caption.hidden = !caption.textContent;
    const fallback = document.createElement('div');
    fallback.className = 'video-fallback';
    fallback.hidden = true;
    content.append(poster, play, caption, fallback);
    el.appendChild(content);
    if (!video.isVideoId(widget.videoId)) {
      showVideoFallback(el, 'invalid');
      return;
    }
    poster.addEventListener('error', () => showVideoFallback(el, 'offline'), { once: true });
    poster.src = video.posterUrl(widget.videoId);
  }

  function showVideoFallback(el, reason) {
    const fallback = el?.querySelector('.video-fallback');
    if (!fallback) return;
    const widget = getWidget(el.dataset.widgetId).widget;
    fallback.replaceChildren();
    const message = document.createElement('span');
    message.textContent = VIDEO_ERROR_MESSAGES[reason] || VIDEO_ERROR_MESSAGES.offline;
    fallback.appendChild(message);
    const href = widget && window.ASMSlideVideo.watchUrl(widget);
    if (href) {
      const link = document.createElement('a');
      link.href = href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = '在 YouTube 開啟';
      fallback.appendChild(link);
    }
    fallback.dataset.reason = reason;
    fallback.classList.toggle('is-notice', reason === 'timeout');
    fallback.hidden = false;
    el.dataset.videoFallback = reason;
  }

  function hideVideoFallback(el) {
    const fallback = el?.querySelector('.video-fallback');
    if (fallback) fallback.hidden = true;
    if (el) delete el.dataset.videoFallback;
  }

  function videoFrames() {
    return Array.from(document.querySelectorAll('iframe.slide-video-frame'));
  }

  function sendVideoCommand(frame, func, args = []) {
    try {
      frame?.contentWindow?.postMessage(JSON.stringify({
        event: 'command', func, args, id: frame.dataset.widgetId, channel: 'widget'
      }), window.ASMSlideVideo.EMBED_ORIGIN);
    } catch (error) {
      console.warn('Failed to control YouTube player', error);
    }
  }

  function startVideoHandshake(frame) {
    clearInterval(frame.__asmVideoHandshake);
    // The YouTube player only reports events after the parent says it listens.
    const listen = () => {
      if (!frame.isConnected || frame.dataset.videoReady === 'true') {
        clearInterval(frame.__asmVideoHandshake);
        return;
      }
      try {
        frame.contentWindow?.postMessage(JSON.stringify({
          event: 'listening', id: frame.dataset.widgetId, channel: 'widget'
        }), window.ASMSlideVideo.EMBED_ORIGIN);
      } catch {}
    };
    listen();
    frame.__asmVideoHandshake = setInterval(listen, 250);
    setTimeout(() => clearInterval(frame.__asmVideoHandshake), VIDEO_READY_TIMEOUT_MS);
  }

  function activateVideoWidget(el, { autoplay = false, preview = false } = {}) {
    const widgetId = el?.dataset.widgetId;
    const widget = widgetId && getWidget(widgetId).widget;
    const content = el?.querySelector('.video-content');
    if (!widget || widget.type !== 'video' || !content || !window.ASMSlideVideo.isVideoId(widget.videoId)) return null;
    let frame = content.querySelector('iframe.slide-video-frame');
    if (frame) {
      frame.dataset.lastActivated = String(performance.now());
      if (autoplay) sendVideoCommand(frame, 'playVideo');
      return frame;
    }
    frame = document.createElement('iframe');
    frame.className = 'slide-video-frame';
    frame.title = widget.title || 'YouTube 影片';
    frame.setAttribute('sandbox', VIDEO_SANDBOX);
    frame.setAttribute('allow', VIDEO_ALLOW);
    frame.setAttribute('allowfullscreen', '');
    frame.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
    frame.dataset.widgetId = widgetId;
    frame.dataset.lastActivated = String(performance.now());
    if (preview) frame.dataset.videoPreview = 'true';
    frame.addEventListener('load', () => startVideoHandshake(frame));
    frame.src = window.ASMSlideVideo.buildEmbedUrl(widget, { autoplay, origin: window.location.origin });
    hideVideoFallback(el);
    content.appendChild(frame);
    el.classList.add('is-video-active');
    frame.__asmVideoReadyTimer = setTimeout(() => {
      if (frame.isConnected && frame.dataset.videoReady !== 'true') showVideoFallback(el, 'timeout');
    }, VIDEO_READY_TIMEOUT_MS);
    updateVideoDiagnostics();
    return frame;
  }

  function deactivateVideoFrame(frame) {
    if (!frame) return;
    clearInterval(frame.__asmVideoHandshake);
    clearTimeout(frame.__asmVideoReadyTimer);
    const el = frame.closest('.slide-widget');
    el?.classList.remove('is-video-active');
    if (el?.dataset.videoFallback === 'timeout') hideVideoFallback(el);
    frame.remove();
    updateVideoDiagnostics();
  }

  function videoWidgetIsShown(el) {
    return !el.classList.contains('fragment') || el.classList.contains('visible');
  }

  function syncVideoPlayback() {
    const editing = document.body.classList.contains('asm-edit-mode');
    const overview = customOverviewOpen || !!reveal?.isOverview?.();
    const current = revealReady ? reveal?.getCurrentSlide?.() : null;
    const others = [];
    videoFrames().forEach(frame => {
      const el = frame.closest('.slide-widget');
      const onCurrent = !!current && frame.closest('section.asm-slide') === current;
      const preview = frame.dataset.videoPreview === 'true';
      if (!el || overview || (editing && !(preview && onCurrent && selectedWidgetKeys.has(el.dataset.widgetId)))
        || (!editing && preview)) {
        deactivateVideoFrame(frame);
        return;
      }
      if (!onCurrent || !videoWidgetIsShown(el)) {
        sendVideoCommand(frame, 'pauseVideo');
        if (!onCurrent) others.push(frame);
      }
    });
    // Like algorithm runtimes, keep one recently left player so returning resumes.
    others.sort((a, b) => Number(b.dataset.lastActivated || 0) - Number(a.dataset.lastActivated || 0))
      .slice(1).forEach(deactivateVideoFrame);
    if (!editing && !overview && current) {
      current.querySelectorAll('.slide-widget.video-widget').forEach(el => {
        const widget = getWidget(el.dataset.widgetId).widget;
        if (!widget?.autoplay || !videoWidgetIsShown(el) || el.dataset.videoAutoplayVisit === String(videoVisitToken)) return;
        el.dataset.videoAutoplayVisit = String(videoVisitToken);
        activateVideoWidget(el, { autoplay: true });
      });
    }
    updateVideoDiagnostics();
  }

  function nextVideoVisit() {
    videoVisitToken += 1;
  }

  function updateVideoDiagnostics() {
    document.body.dataset.videoFrames = String(videoFrames().length);
  }

  function handleVideoStartedPlaying(frame) {
    if (ttsPlayback.active && !ttsPlayback.paused) {
      toggleTtsPause();
      document.body.dataset.videoPausedTts = 'true';
    }
    videoFrames().forEach(other => {
      if (other !== frame && other.dataset.playerState === '1') sendVideoCommand(other, 'pauseVideo');
    });
  }

  function handleVideoMessage(event) {
    if (event.origin !== window.ASMSlideVideo.EMBED_ORIGIN) return;
    const frame = videoFrames().find(item => item.contentWindow === event.source);
    if (!frame) return;
    let data = event.data;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch { return; }
    }
    if (!data || typeof data !== 'object') return;
    const el = frame.closest('.slide-widget');
    if ((data.event === 'onReady' || data.event === 'initialDelivery') && frame.dataset.videoReady !== 'true') {
      frame.dataset.videoReady = 'true';
      clearInterval(frame.__asmVideoHandshake);
      clearTimeout(frame.__asmVideoReadyTimer);
      if (el?.dataset.videoFallback === 'timeout') hideVideoFallback(el);
      sendVideoCommand(frame, 'addEventListener', ['onStateChange']);
      sendVideoCommand(frame, 'addEventListener', ['onError']);
    }
    let state = null;
    if (data.event === 'onStateChange') state = Number(data.info);
    else if (data.event === 'infoDelivery' && data.info && data.info.playerState !== undefined) state = Number(data.info.playerState);
    if (Number.isFinite(state)) {
      const previous = frame.dataset.playerState;
      frame.dataset.playerState = String(state);
      if (state === 1 && previous !== '1') handleVideoStartedPlaying(frame);
    }
    if (data.event === 'onError' && el) {
      const code = Number(data.info);
      deactivateVideoFrame(frame);
      showVideoFallback(el, VIDEO_ERROR_MESSAGES[`error-${code}`] ? `error-${code}` : 'offline');
    }
  }

  // A click inside the cross-origin player moves focus into it, and Reveal
  // stops seeing arrow keys. The click has already reached YouTube by now.
  function returnFocusFromVideoFrame() {
    setTimeout(() => {
      const active = document.activeElement;
      if (!active?.matches?.('iframe.slide-video-frame') || document.body.classList.contains('asm-edit-mode')) return;
      active.blur();
      window.focus();
      document.body.dataset.videoFocusReturned = String((Number(document.body.dataset.videoFocusReturned) || 0) + 1);
    }, 0);
  }

  function handleVideoFacadeClick(event) {
    const el = event.target.closest?.('.slide-widget.video-widget');
    if (!el || document.body.classList.contains('asm-edit-mode') || event.target.closest('.video-fallback a')) return;
    if (el.querySelector('iframe.slide-video-frame')) return;
    const section = el.closest('section.asm-slide');
    if (!section || section !== reveal?.getCurrentSlide?.() || !videoWidgetIsShown(el)) return;
    event.preventDefault();
    event.stopPropagation();
    activateVideoWidget(el, { autoplay: true });
  }

  // 編輯時按影片中間的播放鍵（沒有拖曳）就直接播放，與放映相同；拖曳仍只移動影片。
  // 選取框（Fabric）與物件拖曳都會攔下按下事件，所以在 window 捕捉階段依座標判斷是否按在播放鍵上。
  let videoEditPlayPress = null;
  function videoPlayButtonAt(event) {
    const current = reveal?.getCurrentSlide?.();
    if (!current) return null;
    return [...current.querySelectorAll('.slide-widget.video-widget:not(.is-video-active) .video-play-button')].find(button => {
      const rect = button.getBoundingClientRect();
      return event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom;
    }) || null;
  }
  function handleVideoEditPlayDown(event) {
    videoEditPlayPress = null;
    if (!document.body.classList.contains('asm-edit-mode') || event.button !== 0 || event.shiftKey || event.ctrlKey || event.metaKey) return;
    const button = videoPlayButtonAt(event);
    if (button) videoEditPlayPress = { el: button.closest('.slide-widget'), x: event.clientX, y: event.clientY };
  }
  function handleVideoEditPlayUp(event) {
    const press = videoEditPlayPress;
    videoEditPlayPress = null;
    if (!press || !document.body.classList.contains('asm-edit-mode')) return;
    if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > window.ASMFabricSelection.DRAG_DISTANCE) return;
    // 等選取流程結束（播放中的影片需在選取狀態才會保留）再建立播放器。
    setTimeout(() => {
      if (!press.el.isConnected || !document.body.classList.contains('asm-edit-mode')) return;
      if (!selectedWidgetKeys.has(press.el.dataset.widgetId)) selectWidget(press.el.dataset.widgetId);
      activateVideoWidget(press.el, { autoplay: true, preview: true });
    }, 0);
  }

  function populateVideoEditor(widget) {
    const video = window.ASMSlideVideo;
    const valid = video.isVideoId(widget.videoId);
    if (document.activeElement !== videoUrlInput) videoUrlInput.value = video.shareUrl(widget);
    videoUrlStatus.textContent = valid ? '' : '影片資料無效，請重新貼上網址';
    videoUrlStatus.classList.toggle('is-error', !valid);
    if (document.activeElement !== videoStartInput) videoStartInput.value = video.formatTime(widget.startSeconds);
    if (document.activeElement !== videoEndInput) videoEndInput.value = widget.endSeconds ? video.formatTime(widget.endSeconds) : '';
    if (document.activeElement !== videoTitleInput) videoTitleInput.value = widget.title || '';
    videoAutoplayInput.checked = widget.autoplay === true;
    videoMutedInput.checked = widget.muted === true;
  }

  function updateSelectedVideo(patch) {
    const found = selectedWidgetId && getWidget(selectedWidgetId);
    if (!found?.widget || found.widget.type !== 'video') return;
    const next = { ...found.widget, ...patch };
    updateSelectedWidget({ ...patch, ...window.ASMSlideVideo.normalizeFields(next) });
    const updated = getWidget(selectedWidgetId).widget;
    if (updated) populateVideoEditor(updated);
  }

  function applyVideoUrlInput() {
    const parsed = window.ASMSlideVideo.parseYouTubeInput(videoUrlInput.value);
    if (parsed.error) {
      videoUrlStatus.textContent = parsed.error;
      videoUrlStatus.classList.add('is-error');
      return;
    }
    const found = getWidget(selectedWidgetId);
    if (!found.widget) return;
    const patch = { videoId: parsed.videoId };
    // A URL carrying its own time overrides; a bare link keeps the chosen range.
    if (/[?&#](?:t|start)=/.test(videoUrlInput.value)) patch.startSeconds = parsed.startSeconds;
    if (parsed.endSeconds !== null) patch.endSeconds = parsed.endSeconds;
    if (parsed.videoId !== found.widget.videoId && parsed.aspect !== found.widget.aspect) {
      const size = window.ASMSlideVideo.DEFAULT_SIZE[parsed.aspect];
      Object.assign(patch, {
        aspect: parsed.aspect,
        x: found.widget.x + (found.widget.w - size.w) / 2,
        y: found.widget.y + (found.widget.h - size.h) / 2,
        w: size.w,
        h: size.h
      });
    }
    updateSelectedVideo(patch);
  }

  function applyVideoTimeInput(input, key) {
    const raw = input.value.trim();
    const seconds = raw ? window.ASMSlideVideo.parseTime(raw) : (key === 'startSeconds' ? 0 : null);
    if (raw && seconds === null) {
      videoUrlStatus.textContent = '時間格式例如 90、1:30 或 1m30s';
      videoUrlStatus.classList.add('is-error');
      return;
    }
    videoUrlStatus.textContent = '';
    videoUrlStatus.classList.remove('is-error');
    updateSelectedVideo({ [key]: seconds });
  }

  function openVideoInsertDialog() {
    if (!videoInsertDialog) return;
    videoInsertUrl.value = '';
    refreshVideoInsertPreview();
    if (!videoInsertDialog.open) videoInsertDialog.showModal();
    videoInsertUrl.focus();
  }

  function refreshVideoInsertPreview() {
    const text = videoInsertUrl.value.trim();
    const parsed = text ? window.ASMSlideVideo.parseYouTubeInput(text) : null;
    const valid = !!parsed && !parsed.error;
    confirmVideoInsertBtn.disabled = !valid;
    videoInsertStatus.classList.toggle('is-error', !!parsed?.error);
    videoInsertStatus.textContent = !parsed
      ? '支援 watch、youtu.be、shorts、embed 連結，網址中的開始時間會一併帶入。'
      : parsed.error || `影片 ID ${parsed.videoId}${parsed.startSeconds ? `，從 ${window.ASMSlideVideo.formatTime(parsed.startSeconds)} 開始` : ''}${parsed.aspect === '9:16' ? '（直式 Shorts）' : ''}`;
    videoInsertPoster.hidden = !valid;
    if (valid) videoInsertPoster.src = window.ASMSlideVideo.posterUrl(parsed.videoId);
    else videoInsertPoster.removeAttribute('src');
  }

  function addVideoWidget(input, point = { x: SLIDE_W / 2, y: SLIDE_H / 2 }) {
    const parsed = window.ASMSlideVideo.parseYouTubeInput(input);
    const slide = getSlide();
    if (parsed.error || !slide || slide.kind === 'algorithm-animation') return false;
    slide.widgets = normalizeWidgets(slide.widgets);
    const size = window.ASMSlideVideo.DEFAULT_SIZE[parsed.aspect];
    const widget = normalizeWidgets([{
      id: randomId(),
      type: 'video',
      x: Math.max(24, Math.min(point.x - size.w / 2, SLIDE_W - size.w - 24)),
      y: Math.max(24, Math.min(point.y - size.h / 2, SLIDE_H - size.h - 24)),
      w: size.w,
      h: size.h,
      layerIndex: nextUnifiedLayerIndex(slide, currentFabricCanvas()),
      videoId: parsed.videoId,
      startSeconds: parsed.startSeconds,
      endSeconds: parsed.endSeconds,
      aspect: parsed.aspect,
      autoplay: false,
      muted: false
    }])[0];
    slide.widgets.push(widget);
    saveDeck();
    pendingTool = null;
    updateArmedTool();
    document.body.dataset.lastToolStatus = 'added:video';
    appendWidgetsToCurrentSlide([widget]);
    syncUnifiedLayerStyles(slide, currentFabricCanvas());
    selectWidget(widget.id);
    return true;
  }

  function bindVideoControls() {
    videoInsertUrl?.addEventListener('input', refreshVideoInsertPreview);
    videoInsertDialog?.addEventListener('submit', event => {
      event.preventDefault();
      if (addVideoWidget(videoInsertUrl.value)) videoInsertDialog.close();
    });
    videoInsertDialog?.addEventListener('keydown', event => event.stopPropagation());
    document.getElementById('cancelVideoInsertBtn')?.addEventListener('click', () => videoInsertDialog.close());
    document.getElementById('closeVideoInsertBtn')?.addEventListener('click', () => videoInsertDialog.close());
    document.getElementById('exitVideoEditorBtn')?.addEventListener('click', clearWidgetSelection);
    videoUrlInput?.addEventListener('change', applyVideoUrlInput);
    videoUrlInput?.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); applyVideoUrlInput(); } });
    videoStartInput?.addEventListener('change', () => applyVideoTimeInput(videoStartInput, 'startSeconds'));
    videoEndInput?.addEventListener('change', () => applyVideoTimeInput(videoEndInput, 'endSeconds'));
    videoTitleInput?.addEventListener('change', () => updateSelectedVideo({ title: videoTitleInput.value }));
    videoAutoplayInput?.addEventListener('change', () => updateSelectedVideo({ autoplay: videoAutoplayInput.checked }));
    videoMutedInput?.addEventListener('change', () => updateSelectedVideo({ muted: videoMutedInput.checked }));
    window.addEventListener('pointerdown', handleVideoEditPlayDown, true);
    window.addEventListener('pointerup', handleVideoEditPlayUp, true);
    window.addEventListener('message', handleVideoMessage);
    window.addEventListener('blur', returnFocusFromVideoFrame);
    document.addEventListener('click', handleVideoFacadeClick, true);
  }

  // -----------------------------------------------------------------------------
  // 投影片新增、刪除與搬移
  // 所有排序操作直接改 deck 的群組結構，之後重建位置索引並保持使用者焦點在受影響頁面。
  // -----------------------------------------------------------------------------
  function insertSlideNearCurrent(slide) {
    const group = getGroup();
    if (!group) return;
    if (group.slides.length > 1 || currentV > 0) {
      group.slides.splice(currentV + 1, 0, slide);
      currentV += 1;
    } else {
      deck.groups.splice(currentH + 1, 0, {
        id: randomId(),
        slides: [slide]
      });
      currentH += 1;
      currentV = 0;
    }
    markSlidesEntering([slide.id]);
    saveDeck();
    renderDeck();
    if (customOverviewOpen) {
      overviewSelectedSlideId = slide.id;
      overviewSelectedSlideIds = new Set([slide.id]);
      overviewSelectionAnchorId = slide.id;
      refreshCustomOverviewAfterFabricBuild({ scroll: true });
    }
  }

  function addSlideNearCurrent() {
    insertSlideNearCurrent(createBlankSlide());
  }

  function insertSlideRightOf(slideId, slide) {
    const pos = slidePositions.get(slideId);
    if (!pos) return;
    deck.groups.splice(pos.h + 1, 0, {
      id: randomId(),
      slides: [slide]
    });
    currentH = pos.h + 1;
    currentV = 0;
    markSlidesEntering([slide.id]);
    saveDeck();
    renderDeck();
    refreshCustomOverviewAfterInsert(slide.id);
  }

  function insertSlideBelow(slideId, slide) {
    const pos = slidePositions.get(slideId);
    const group = pos && deck.groups[pos.h];
    if (!group) return;
    group.slides.splice(pos.v + 1, 0, slide);
    currentH = pos.h;
    currentV = pos.v + 1;
    markSlidesEntering([slide.id]);
    saveDeck();
    renderDeck();
    refreshCustomOverviewAfterInsert(slide.id);
  }

  function refreshCustomOverviewAfterInsert(slideId) {
    if (!customOverviewOpen) return;
    overviewSelectedSlideId = slideId;
    overviewSelectedSlideIds = new Set([slideId]);
    overviewSelectionAnchorId = slideId;
    refreshCustomOverviewAfterFabricBuild({ scroll: true });
  }

  function handleSlideEdgeAddClick(event) {
    const rightButton = event.target.closest && event.target.closest('[data-add-slide-right]');
    const bottomButton = event.target.closest && event.target.closest('[data-add-slide-bottom]');
    const button = rightButton || bottomButton;
    if (!button) return false;
    event.preventDefault();
    event.stopPropagation();
    if (event.stopImmediatePropagation) event.stopImmediatePropagation();
    const slideId = rightButton ? rightButton.dataset.addSlideRight : bottomButton.dataset.addSlideBottom;
    if (rightButton) insertSlideRightOf(slideId, createBlankSlide());
    else insertSlideBelow(slideId, createBlankSlide());
    return true;
  }

  function addAlgorithmSlideNearCurrent() {
    const slide = createAlgorithmAnimationSlide();
    insertSlideNearCurrent(slide);
    requestAnimationFrame(() => openAlgorithmEditor(slide.id));
  }

  function deleteOverviewSelectedSlide() {
    if (slideMutationInFlight) return;
    const ids = customOverviewOpen
      ? selectedOverviewSlideIds()
      : [getSlide()?.id].filter(Boolean);
    if (!ids.length || totalSlides() <= 1) return;
    const removableIds = ids.slice(0, Math.max(0, totalSlides() - 1));
    if (!removableIds.length) return;
    const beforeOrder = flatSlideIds();
    const firstDeletedIndex = beforeOrder.findIndex(id => removableIds.includes(id));
    runSlideDeleteTransition(removableIds, () => {
      removeSlidesByIds(removableIds);
      const afterOrder = flatSlideIds();
      const fallbackId = afterOrder[Math.min(Math.max(0, firstDeletedIndex), afterOrder.length - 1)] || afterOrder[0] || null;
      if (fallbackId) {
        overviewSelectedSlideId = fallbackId;
        overviewSelectedSlideIds = new Set([fallbackId]);
        overviewSelectionAnchorId = fallbackId;
        const pos = slidePositions.get(fallbackId);
        if (pos) {
          currentH = pos.h;
          currentV = pos.v;
        }
      }
      saveDeck();
      renderDeck();
    });
  }

  function markSlidesEntering(slideIds) {
    const ids = slideIds.filter(Boolean);
    ids.forEach(id => {
      slidePageEnteringIds.add(id);
      overviewPageEnteringIds.add(id);
    });
    setTimeout(() => ids.forEach(id => {
      slidePageEnteringIds.delete(id);
      overviewPageEnteringIds.delete(id);
    }), 5000);
  }

  function applySlidePageEnterState(element, slideId) {
    if (!element) return;
    const enteringIds = element.classList.contains('custom-overview-thumb')
      ? overviewPageEnteringIds
      : slidePageEnteringIds;
    if (!enteringIds.has(slideId)) return;
    enteringIds.delete(slideId);
    element.classList.add('is-page-entering');
    requestAnimationFrame(() => requestAnimationFrame(() => element.classList.remove('is-page-entering')));
  }

  function runSlideDeleteTransition(slideIds, commit) {
    const idSet = new Set(slideIds);
    const selector = customOverviewOpen ? '.custom-overview-thumb' : 'section.asm-slide';
    const targets = Array.from(document.querySelectorAll(selector)).filter(element => idSet.has(element.dataset.slideId));
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (!targets.length || reducedMotion) {
      commit();
      return;
    }
    slideMutationInFlight = true;
    targets.forEach(element => element.classList.add('is-page-deleting'));
    setTimeout(() => {
      slideMutationInFlight = false;
      commit();
    }, 220);
  }

  function totalSlides() {
    return deck.groups.reduce((sum, group) => sum + group.slides.length, 0);
  }

  function removeSlideById(slideId) {
    const pos = slidePositions.get(slideId);
    if (!pos) return null;
    const [slide] = deck.groups[pos.h].slides.splice(pos.v, 1);
    if (!deck.groups[pos.h].slides.length) deck.groups.splice(pos.h, 1);
    rebuildPositions();
    return slide;
  }

  function removeSlidesByIds(slideIds) {
    const idSet = new Set(slideIds);
    const orderedIds = flatSlideIds().filter(id => idSet.has(id));
    const removed = new Map();
    const positions = orderedIds
      .map(id => ({ id, pos: slidePositions.get(id) }))
      .filter(item => item.pos)
      .sort((a, b) => b.pos.h - a.pos.h || b.pos.v - a.pos.v);
    positions.forEach(({ id, pos }) => {
      const [slide] = deck.groups[pos.h].slides.splice(pos.v, 1);
      if (slide) removed.set(id, slide);
    });
    deck.groups = deck.groups.filter(group => group.slides.length);
    rebuildPositions();
    return orderedIds.map(id => removed.get(id)).filter(Boolean);
  }

  function moveSlide(sourceId, targetId, side, { selectMoved = true } = {}) {
    if (!sourceId || !targetId || sourceId === targetId) return;
    const previousSelectedSlideId = overviewSelectedSlideId;
    const previousCurrentSlideId = getSlide()?.id;
    let targetPos = slidePositions.get(targetId);
    if (!targetPos) return;
    const moved = removeSlideById(sourceId);
    if (!moved) return;
    targetPos = slidePositions.get(targetId);
    if (!targetPos) return;

    if (side === 'left' || side === 'right') {
      const insertAt = targetPos.h + (side === 'right' ? 1 : 0);
      deck.groups.splice(insertAt, 0, { id: randomId(), slides: [moved] });
      currentH = insertAt;
      currentV = 0;
    } else {
      const group = deck.groups[targetPos.h];
      const insertAt = targetPos.v + (side === 'down' ? 1 : 0);
      group.slides.splice(insertAt, 0, moved);
      currentH = targetPos.h;
      currentV = insertAt;
    }

    rebuildPositions();
    if (selectMoved) {
      overviewSelectedSlideId = moved.id;
      overviewSelectedSlideIds = new Set([moved.id]);
      overviewSelectionAnchorId = moved.id;
      const movedPos = slidePositions.get(moved.id);
      if (movedPos) {
        currentH = movedPos.h;
        currentV = movedPos.v;
      }
    } else {
      overviewSelectedSlideId = previousSelectedSlideId;
      const currentPos = slidePositions.get(previousCurrentSlideId);
      if (currentPos) {
        currentH = currentPos.h;
        currentV = currentPos.v;
      }
    }
    saveDeck();
    renderDeck();
  }

  function moveSlidesAsHorizontalRow(sourceIds, targetId, side) {
    const orderedSourceIds = orderedOverviewIds(sourceIds);
    if (orderedSourceIds.length <= 1) {
      moveSlide(orderedSourceIds[0], targetId, side, { selectMoved: false });
      return;
    }
    if (!targetId || orderedSourceIds.includes(targetId)) return;
    const previousCurrentSlideId = getSlide()?.id;
    const normalizedSide = (side === 'right' || side === 'down') ? 'right' : 'left';
    const movedSlides = removeSlidesByIds(orderedSourceIds);
    if (!movedSlides.length) return;
    const targetPos = slidePositions.get(targetId);
    if (!targetPos) return;
    const insertAt = targetPos.h + (normalizedSide === 'right' ? 1 : 0);
    const groups = movedSlides.map(slide => ({ id: randomId(), slides: [slide] }));
    deck.groups.splice(insertAt, 0, ...groups);
    rebuildPositions();
    overviewSelectedSlideIds = new Set(movedSlides.map(slide => slide.id));
    overviewSelectedSlideId = movedSlides[0]?.id || null;
    overviewSelectionAnchorId = overviewSelectedSlideId;
    const movedPos = overviewSelectedSlideId && slidePositions.get(overviewSelectedSlideId);
    const previousPos = previousCurrentSlideId && slidePositions.get(previousCurrentSlideId);
    if (previousPos) {
      currentH = previousPos.h;
      currentV = previousPos.v;
    } else if (movedPos) {
      currentH = movedPos.h;
      currentV = movedPos.v;
    }
    saveDeck();
    renderDeck();
  }

  function selectAllCustomOverviewSlides() {
    applyCustomOverviewSelection(flatSlideIds(), overviewSelectedSlideId || getSlide()?.id || flatSlideIds()[0], overviewSelectionAnchorId || getSlide()?.id);
  }

  function copyCustomOverviewSlides() {
    const selectedIds = selectedOverviewSlideIds();
    slideClipboard = selectedIds
      .map(id => {
        const pos = slidePositions.get(id);
        return pos ? getSlide(pos.h, pos.v) : null;
      })
      .filter(Boolean)
      .map(slide => clone(slide));
  }

  function cutCustomOverviewSlides() {
    copyCustomOverviewSlides();
    if (!slideClipboard.length) return;
    deleteOverviewSelectedSlide();
  }

  function pasteCustomOverviewSlides() {
    if (!slideClipboard.length) return;
    const targetId = overviewSelectedSlideId || getSlide()?.id;
    const targetPos = targetId && slidePositions.get(targetId);
    if (!targetPos) return;
    const pastedSlides = slideClipboard.map(cloneSlideForPaste);
    const insertAt = targetPos.h + 1;
    deck.groups.splice(insertAt, 0, ...pastedSlides.map(slide => ({ id: randomId(), slides: [slide] })));
    rebuildPositions();
    overviewSelectedSlideIds = new Set(pastedSlides.map(slide => slide.id));
    overviewSelectedSlideId = pastedSlides[0]?.id || null;
    overviewSelectionAnchorId = overviewSelectedSlideId;
    const pos = overviewSelectedSlideId && slidePositions.get(overviewSelectedSlideId);
    if (pos) {
      currentH = pos.h;
      currentV = pos.v;
    }
    markSlidesEntering(pastedSlides.map(slide => slide.id));
    saveDeck();
    renderDeck();
    if (customOverviewOpen) {
      refreshCustomOverviewAfterFabricBuild({ scroll: true });
    }
  }

  // -----------------------------------------------------------------------------
  // 自訂總覽與多張投影片剪貼簿
  // 自訂總覽以 deck 順序為資料來源，縮圖採簽章快取；多選、剪下與貼上都保持原相對順序。
  // -----------------------------------------------------------------------------
  function openCustomOverview() {
    if (!customOverview || customOverviewOpen || !document.body.classList.contains('asm-edit-mode')) return;
    if (reveal && reveal.isOverview && reveal.isOverview()) reveal.toggleOverview();
    customOverviewOpen = true;
    syncVideoPlayback();
    syncSlideOrderToggle();
    overviewSelectedSlideId = getSlide()?.id || overviewSelectedSlideId;
    overviewSelectedSlideIds = new Set([overviewSelectedSlideId].filter(Boolean));
    overviewSelectionAnchorId = overviewSelectedSlideId;
    customOverview.hidden = false;
    overviewChrome.hidden = true;
    document.body.classList.add('custom-overview-open');
    showOverviewSidebarPanel();
    hideObjectToolbar();
    exitWidgetEditorIfNeeded();
    fabricCanvases.forEach(canvas => {
      canvas.skipTargetFind = true;
      canvas.discardActiveObject();
    });
    renderCustomOverview();
    setOverviewViewportZoom(overviewViewportZoom);
    requestAnimationFrame(() => scrollCustomOverviewSelectionIntoView());
  }

  function closeCustomOverview() {
    if (!customOverviewOpen) return;
    const pos = overviewSelectedSlideId && slidePositions.get(overviewSelectedSlideId);
    if (pos) {
      currentH = pos.h;
      currentV = pos.v;
    }
    customOverviewOpen = false;
    refreshSlideZoomControls(slideViewportZoom);
    syncSlideOrderToggle();
    customOverviewDrag = null;
    clearDropPreview();
    clearCustomOverviewDragGhost();
    if (customOverview) customOverview.hidden = true;
    overviewChrome.hidden = true;
    document.body.classList.remove('custom-overview-open');
    showDefaultPanel();
    fabricCanvases.forEach(canvas => {
      canvas.skipTargetFind = false;
    });
    if (reveal) {
      reveal.slide(currentH, currentV);
      reveal.layout();
    }
    applyEditMode(document.body.classList.contains('asm-edit-mode'));
  }

  function renderCustomOverview() {
    if (!customOverviewBoard || !customOverviewOpen) return;
    rebuildPositions();
    if (overviewDeleteSlideBtn) overviewDeleteSlideBtn.disabled = totalSlides() <= 1;
    customOverviewBoard.innerHTML = '';
    deck.groups.forEach((group, h) => {
      const column = document.createElement('div');
      column.className = 'custom-overview-column';
      column.dataset.h = String(h);
      group.slides.forEach((slide, v) => column.appendChild(createCustomOverviewThumb(slide, h, v)));
      customOverviewBoard.appendChild(column);
    });
  }

  function flatSlideIds() {
    return deck.groups.flatMap(group => group.slides.map(slide => slide.id));
  }

  function orderedOverviewIds(ids) {
    const idSet = new Set(ids);
    return flatSlideIds().filter(id => idSet.has(id));
  }

  function selectedOverviewSlideIds() {
    const ordered = orderedOverviewIds(overviewSelectedSlideIds);
    if (ordered.length) return ordered;
    return [overviewSelectedSlideId || getSlide()?.id].filter(Boolean);
  }

  function slideOrderThumbnailSignature(slide) {
    return JSON.stringify([
      slide?.kind || '',
      slide?.canvas || null,
      slide?.widgets || [],
      slide?.animation || null
    ]);
  }

  function slideOrderThumbnailEntry(slide) {
    const entry = slide && slideOrderThumbnailCache.get(slide.id);
    return entry?.signature === slideOrderThumbnailSignature(slide) ? entry : null;
  }

  function ensureSlideOrderThumbnail(slide) {
    if (!slide || !window.AlgoDeckThumbnail?.createSlide) return Promise.resolve(slideCanvasDataUrl(slide));
    const signature = slideOrderThumbnailSignature(slide);
    const cached = slideOrderThumbnailCache.get(slide.id);
    if (cached?.signature === signature) return cached.promise || Promise.resolve(cached.src);
    const entry = { signature, src: '', promise: null };
    entry.promise = window.AlgoDeckThumbnail.createSlide(clone(slide)).then(src => {
      if (slideOrderThumbnailCache.get(slide.id) === entry) {
        entry.src = src;
        entry.promise = null;
      }
      return src;
    }).catch(() => slideCanvasDataUrl(slide));
    slideOrderThumbnailCache.set(slide.id, entry);
    return entry.promise;
  }

  function createCustomOverviewThumb(slide, h, v) {
    const thumb = document.createElement('button');
    thumb.type = 'button';
    thumb.className = 'custom-overview-thumb';
    thumb.dataset.slideId = slide.id;
    thumb.dataset.h = String(h);
    thumb.dataset.v = String(v);
    applySlidePageEnterState(thumb, slide.id);
    thumb.classList.toggle('is-selected', overviewSelectedSlideIds.has(slide.id));
    thumb.setAttribute('aria-label', `Slide ${h + 1}${v ? `.${v + 1}` : ''}`);

    const mini = document.createElement('div');
    mini.className = 'custom-overview-mini';
    const pageNumber = document.createElement('span');
    pageNumber.className = 'custom-overview-page-number';
    pageNumber.textContent = String(flatSlideIds().indexOf(slide.id) + 1);

    const image = document.createElement('img');
    image.className = 'custom-overview-snapshot';
    image.alt = '';
    image.draggable = false;
    image.src = slideOrderThumbnailEntry(slide)?.src || slideCanvasDataUrl(slide);
    mini.appendChild(image);
    thumb.append(mini, pageNumber);
    ensureSlideOrderThumbnail(slide).then(src => {
      if (!image.isConnected || thumb.dataset.slideId !== slide.id) return;
      image.src = src;
      thumb.dataset.thumbnailReady = 'true';
    });
    return thumb;
  }

  function slideCanvasDataUrl(slide) {
    const canvas = fabricCanvases.get(slide.id);
    try {
      if (canvas && canvas.toDataURL) {
        const bleed = canvas.__asmBleed ?? FABRIC_BLEED;
        return canvas.toDataURL({ format: 'png', left: bleed, top: bleed, width: SLIDE_W, height: SLIDE_H });
      }
      const el = document.getElementById(`fabric-${slide.id}`);
      if (el && el.toDataURL) return el.toDataURL('image/png');
    } catch (err) {
      // A blank fallback keeps the overview usable even if a canvas cannot be exported.
    }
    return 'data:image/svg+xml;charset=utf-8,%3Csvg xmlns="http://www.w3.org/2000/svg" width="1280" height="720"%3E%3Crect width="1280" height="720" fill="%23fbfcfa"/%3E%3C/svg%3E';
  }

  function scrollCustomOverviewSelectionIntoView() {
    const selected = customOverviewBoard && customOverviewBoard.querySelector('.custom-overview-thumb.is-selected');
    if (selected) selected.scrollIntoView({ block: 'center', inline: 'center' });
  }

  function selectCustomOverviewSlide(slideId) {
    if (!slideId) return;
    overviewSelectedSlideIds = new Set([slideId]);
    overviewSelectionAnchorId = slideId;
    overviewSelectedSlideId = slideId;
    const pos = slidePositions.get(slideId);
    if (pos) {
      currentH = pos.h;
      currentV = pos.v;
    }
    customOverviewBoard?.querySelectorAll('.custom-overview-thumb').forEach(thumb => {
      thumb.classList.toggle('is-selected', thumb.dataset.slideId === slideId);
    });
  }

  function applyCustomOverviewSelection(slideIds, focusId, anchorId = focusId) {
    const orderedIds = orderedOverviewIds(slideIds);
    overviewSelectedSlideIds = new Set(orderedIds);
    overviewSelectedSlideId = focusId || orderedIds[orderedIds.length - 1] || null;
    overviewSelectionAnchorId = anchorId || overviewSelectedSlideId;
    const pos = overviewSelectedSlideId && slidePositions.get(overviewSelectedSlideId);
    if (pos) {
      currentH = pos.h;
      currentV = pos.v;
    }
    customOverviewBoard?.querySelectorAll('.custom-overview-thumb').forEach(thumb => {
      thumb.classList.toggle('is-selected', overviewSelectedSlideIds.has(thumb.dataset.slideId));
    });
  }

  function selectCustomOverviewSlideFromEvent(slideId, event) {
    if (!slideId) return;
    const order = flatSlideIds();
    if (event.shiftKey && overviewSelectionAnchorId && order.includes(overviewSelectionAnchorId)) {
      const start = order.indexOf(overviewSelectionAnchorId);
      const end = order.indexOf(slideId);
      const [from, to] = start <= end ? [start, end] : [end, start];
      applyCustomOverviewSelection(order.slice(from, to + 1), slideId, overviewSelectionAnchorId);
      return;
    }
    if (event.ctrlKey || event.metaKey) {
      const next = new Set(overviewSelectedSlideIds);
      if (next.has(slideId)) next.delete(slideId);
      else next.add(slideId);
      if (!next.size) next.add(slideId);
      const ordered = orderedOverviewIds(next);
      applyCustomOverviewSelection(next, next.has(slideId) ? slideId : ordered[ordered.length - 1], slideId);
      return;
    }
    selectCustomOverviewSlide(slideId);
  }

  function bindOverviewEvents() {
    reveal.on('overviewshown', () => {
      if (!document.body.classList.contains('asm-edit-mode')) return;
      overviewChrome.hidden = false;
      hideObjectToolbar();
      fabricCanvases.forEach(canvas => {
        canvas.skipTargetFind = true;
        canvas.discardActiveObject();
      });
      prepareOverview();
      applyOverviewPan();
      refreshOverviewScrollbars();
      setOverviewShieldVisible(true);
    });

    reveal.on('overviewhidden', () => {
      overviewChrome.hidden = true;
      clearDropPreview();
      overviewPanX = 0;
      overviewPanY = 0;
      applyOverviewPan();
      setOverviewScrollbarsVisible(false);
      setOverviewShieldVisible(false);
      applyEditMode(document.body.classList.contains('asm-edit-mode'));
    });
  }

  function prepareOverview() {
    document.querySelectorAll('section.asm-slide').forEach(section => {
      section.draggable = false;
      section.classList.remove('is-overview-selected');
    });
  }

  function syncSlideOrderToggle() {
    if (!slideOrderToggleBtn) return;
    slideOrderToggleBtn.setAttribute('aria-pressed', String(customOverviewOpen));
    slideOrderToggleBtn.classList.toggle('is-armed', customOverviewOpen);
    slideOrderToggleBtn.title = customOverviewOpen ? '返回投影片編輯 (Esc)' : '調整投影片順序 (Esc)';
    slideOrderToggleBtn.setAttribute('aria-label', customOverviewOpen ? '返回投影片編輯' : '調整投影片順序');
  }

  function bindCustomOverview() {
    slideOrderToggleBtn?.addEventListener('keydown', event => {
      // Keep native button activation; Reveal must not consume Space/Enter.
      if (event.key === ' ' || event.key === 'Enter') event.stopPropagation();
    });
    slideOrderToggleBtn?.addEventListener('click', () => {
      if (sharedAccess === 'view' || !document.body.classList.contains('asm-edit-mode')) return;
      if (customOverviewOpen) closeCustomOverview();
      else openCustomOverview();
    });
    customOverviewViewport?.addEventListener('wheel', event => {
      if (!customOverviewOpen) return;
      event.preventDefault();
      const dominantDelta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
      const unit = event.deltaMode === 1 ? 28 : (event.deltaMode === 2 ? window.innerWidth : 1);
      if (customOverviewRightMouseDown || (event.buttons & 2)) customOverviewViewport.scrollTop += dominantDelta * unit;
      else customOverviewViewport.scrollLeft += dominantDelta * unit;
    }, { passive: false });

    customOverviewViewport?.addEventListener('contextmenu', event => {
      if (!customOverviewOpen) return;
      event.preventDefault();
    });

    customOverviewViewport?.addEventListener('pointerdown', event => {
      if (!customOverviewOpen || event.button !== 2) return;
      customOverviewRightMouseDown = true;
      event.preventDefault();
    }, true);

    document.addEventListener('pointerup', event => {
      if (event.button === 2 || event.buttons === 0) customOverviewRightMouseDown = false;
    }, true);

    document.addEventListener('pointercancel', () => {
      customOverviewRightMouseDown = false;
    }, true);

    window.addEventListener('blur', () => {
      customOverviewRightMouseDown = false;
    });

    customOverviewBoard?.addEventListener('click', event => {
      if (!customOverviewOpen) return;
      if (suppressCustomOverviewClick) {
        event.preventDefault();
        suppressCustomOverviewClick = false;
        return;
      }
      const thumb = event.target.closest('.custom-overview-thumb');
      if (!thumb) return;
      selectCustomOverviewSlideFromEvent(thumb.dataset.slideId, event);
    });

    const begin = event => {
      if (!customOverviewOpen || event.button !== 0) return;
      const thumb = event.target.closest && event.target.closest('.custom-overview-thumb');
      if (!thumb) return;
      event.preventDefault();
      event.stopPropagation();
      const slideId = thumb.dataset.slideId;
      if (!event.shiftKey && !event.ctrlKey && !event.metaKey && !overviewSelectedSlideIds.has(slideId)) {
        selectCustomOverviewSlide(slideId);
      }
      const sourceIds = overviewSelectedSlideIds.has(slideId) ? selectedOverviewSlideIds() : [slideId];
      customOverviewDrag = {
        sourceId: slideId,
        sourceIds,
        sourceEl: thumb,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        active: false,
        ghost: null
      };
      if (event.pointerId != null && customOverviewViewport.setPointerCapture) {
        try {
          customOverviewViewport.setPointerCapture(event.pointerId);
        } catch (err) {
          // Document listeners keep the drag alive if pointer capture is unavailable.
        }
      }
    };

    const move = event => {
      if (!customOverviewDrag || !customOverviewOpen) return;
      if (customOverviewDrag.pointerId != null && event.pointerId != null && event.pointerId !== customOverviewDrag.pointerId) return;
      event.preventDefault();
      event.stopPropagation();
      const moved = Math.abs(event.clientX - customOverviewDrag.startX) + Math.abs(event.clientY - customOverviewDrag.startY);
      if (moved < 8) return;
      if (!customOverviewDrag.active) {
        customOverviewDrag.active = true;
        customOverviewDrag.sourceEls = customOverviewDrag.sourceIds
          .map(id => customOverviewBoard.querySelector(`.custom-overview-thumb[data-slide-id="${id}"]`))
          .filter(Boolean);
        customOverviewDrag.sourceEls.forEach(el => el.classList.add('is-overview-drag-source'));
        customOverviewDrag.ghost = createCustomOverviewDragGhost(customOverviewDrag.sourceEls);
      }
      updateCustomOverviewDragGhost(customOverviewDrag, event);
      const candidate = customOverviewDropCandidate(event.clientX, event.clientY, customOverviewDrag.sourceIds);
      if (!candidate) {
        clearDropPreview();
        return;
      }
      showCustomOverviewDropPreview(candidate);
    };

    const end = event => {
      if (!customOverviewDrag) return;
      if (customOverviewDrag.pointerId != null && event.pointerId != null && event.pointerId !== customOverviewDrag.pointerId) return;
      event.preventDefault();
      event.stopPropagation();
      const drag = customOverviewDrag;
      customOverviewDrag = null;
      clearDropPreview();
      clearCustomOverviewDragGhost(drag);
      suppressCustomOverviewClick = true;
      setTimeout(() => {
        suppressCustomOverviewClick = false;
      }, 120);
      if (event.pointerId != null && customOverviewViewport.releasePointerCapture) {
        try {
          customOverviewViewport.releasePointerCapture(event.pointerId);
        } catch (err) {
          // The browser may have already released this pointer.
        }
      }
      if (!drag.active) {
        selectCustomOverviewSlideFromEvent(drag.sourceId, event);
        return;
      }
      const candidate = customOverviewDropCandidate(event.clientX, event.clientY, drag.sourceIds);
      if (!candidate || candidate.noOp) {
        renderCustomOverview();
        return;
      }
      if (drag.sourceIds.length > 1) {
        moveSlidesAsHorizontalRow(drag.sourceIds, candidate.section.dataset.slideId, candidate.side);
      } else {
        moveSlide(drag.sourceId, candidate.section.dataset.slideId, candidate.side, { selectMoved: false });
      }
    };

    customOverviewViewport?.addEventListener('pointerdown', begin, true);
    document.addEventListener('pointermove', move, true);
    document.addEventListener('pointerup', end, true);
    document.addEventListener('pointercancel', end, true);
  }

  // -----------------------------------------------------------------------------
  // 自訂總覽拖放幾何
  // 拖曳時以縮圖中心與群組間距計算候選插入點，預覽線不修改 deck，pointerup 才提交排序。
  // -----------------------------------------------------------------------------
  function customOverviewThumbFromPoint(x, y, excludedIds = new Set()) {
    return document.elementsFromPoint(x, y)
      .find(el => el.matches && el.matches('.custom-overview-thumb') && !excludedIds.has(el.dataset.slideId));
  }

  function nearestCustomOverviewThumbFromPoint(x, y, excludedIds = new Set()) {
    const direct = customOverviewThumbFromPoint(x, y, excludedIds);
    if (direct) return direct;
    let best = null;
    customOverviewBoard?.querySelectorAll('.custom-overview-thumb').forEach(thumb => {
      if (excludedIds.has(thumb.dataset.slideId)) return;
      const rect = thumb.getBoundingClientRect();
      const dx = x < rect.left ? rect.left - x : (x > rect.right ? x - rect.right : 0);
      const dy = y < rect.top ? rect.top - y : (y > rect.bottom ? y - rect.bottom : 0);
      const distance = dx * dx + dy * dy;
      if (!best || distance < best.distance) best = { thumb, distance };
    });
    if (!best) return null;
    const rect = best.thumb.getBoundingClientRect();
    const maxDistance = Math.max(70, Math.min(rect.width, rect.height) * 0.75);
    return best.distance <= maxDistance * maxDistance ? best.thumb : null;
  }

  function customOverviewDropCandidate(x, y, sourceIds) {
    const ids = Array.isArray(sourceIds) ? sourceIds.filter(Boolean) : [sourceIds].filter(Boolean);
    if (!ids.length) return null;
    const excludedIds = new Set(ids);
    const section = nearestCustomOverviewThumbFromPoint(x, y, excludedIds);
    if (!section) return null;
    const sideInfo = dropSideInfo({ clientX: x, clientY: y }, section);
    if (!sideInfo || sideInfo.distance > 0.5) return null;
    const side = ids.length > 1
      ? ((sideInfo.side === 'right' || sideInfo.side === 'down') ? 'right' : 'left')
      : sideInfo.side;
    const noOp = ids.length === 1 && isNoOpSlideMove(ids[0], section.dataset.slideId, side);
    if (ids.length === 1 && !noOp && !isValidSlideMove(ids[0], section.dataset.slideId, side)) return null;
    return { section, side, sourceId: ids[0], sourceIds: ids, noOp };
  }

  function showCustomOverviewDropPreview(candidate) {
    clearDropPreview();
    const line = ensureOverviewDropLine();
    const rect = customOverviewInsertionLineRect(candidate.section, candidate.side);
    const thickness = 6;
    if (candidate.side === 'up' || candidate.side === 'down') {
      line.style.left = `${rect.left}px`;
      line.style.top = `${rect.y - thickness / 2}px`;
      line.style.width = `${rect.width}px`;
      line.style.height = `${thickness}px`;
    } else {
      line.style.left = `${rect.x - thickness / 2}px`;
      line.style.top = `${rect.top}px`;
      line.style.width = `${thickness}px`;
      line.style.height = `${rect.height}px`;
    }
    line.style.display = 'block';
    dropPreview = { section: candidate.section, side: candidate.side };
  }

  function customOverviewInsertionLineRect(section, side) {
    const rect = section.getBoundingClientRect();
    const gapX = customOverviewGap('x');
    const gapY = customOverviewGap('y', Number(section.dataset.h || 0));
    const fake = { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height };
    if (side === 'left') {
      fake.left = rect.left - gapX - rect.width;
      fake.right = fake.left + rect.width;
    }
    if (side === 'right') {
      fake.left = rect.right + gapX;
      fake.right = fake.left + rect.width;
    }
    if (side === 'up') {
      fake.top = rect.top - gapY - rect.height;
      fake.bottom = fake.top + rect.height;
    }
    if (side === 'down') {
      fake.top = rect.bottom + gapY;
      fake.bottom = fake.top + rect.height;
    }
    const overhang = 8;
    if (side === 'up' || side === 'down') {
      const y = side === 'up' ? (fake.bottom + rect.top) / 2 : (rect.bottom + fake.top) / 2;
      return {
        left: Math.min(rect.left, fake.left) - overhang,
        y,
        width: Math.max(rect.right, fake.right) - Math.min(rect.left, fake.left) + overhang * 2
      };
    }
    const x = side === 'left' ? (fake.right + rect.left) / 2 : (rect.right + fake.left) / 2;
    return {
      x,
      top: Math.min(rect.top, fake.top) - overhang,
      height: Math.max(rect.bottom, fake.bottom) - Math.min(rect.top, fake.top) + overhang * 2
    };
  }

  function customOverviewGap(axis, h = null) {
    const selector = axis === 'x'
      ? '.custom-overview-column'
      : `.custom-overview-thumb[data-h="${h}"]`;
    const intervals = Array.from(customOverviewBoard?.querySelectorAll(selector) || [])
      .map(el => {
        const rect = el.getBoundingClientRect();
        return axis === 'x' ? { start: rect.left, end: rect.right } : { start: rect.top, end: rect.bottom };
      })
      .filter(interval => interval.end - interval.start > 1)
      .sort((a, b) => a.start - b.start);
    let gap = Infinity;
    for (let index = 1; index < intervals.length; index += 1) {
      const nextGap = intervals[index].start - intervals[index - 1].end;
      if (nextGap > 0.5 && nextGap < gap) gap = nextGap;
    }
    return Number.isFinite(gap) ? gap : (axis === 'x' ? 34 : 28);
  }

  function createCustomOverviewDragGhost(thumbs) {
    const sourceThumbs = Array.isArray(thumbs) ? thumbs : [thumbs].filter(Boolean);
    if (!sourceThumbs.length) return null;
    const rect = sourceThumbs[0].getBoundingClientRect();
    const ghost = document.createElement('div');
    ghost.className = 'overview-drag-ghost custom-overview-multi-ghost';
    ghost.dataset.previewMode = 'thumbnail';
    sourceThumbs.forEach(thumb => {
      const thumbRect = thumb.getBoundingClientRect();
      const frame = document.createElement('div');
      frame.className = 'custom-overview-drag-thumbnail';
      frame.style.width = `${thumbRect.width}px`;
      frame.style.height = `${thumbRect.height}px`;
      const sourceImage = thumb.querySelector('.custom-overview-snapshot');
      const image = document.createElement('img');
      image.className = 'custom-overview-drag-snapshot';
      image.alt = '';
      image.draggable = false;
      image.src = sourceImage?.src || '';
      frame.appendChild(image);
      ghost.appendChild(frame);
    });
    if (sourceThumbs.length > 1) {
      const badge = document.createElement('span');
      badge.className = 'custom-overview-drag-count';
      badge.textContent = String(sourceThumbs.length);
      ghost.appendChild(badge);
    }
    ghost.setAttribute('aria-hidden', 'true');
    ghost.style.left = `${rect.left}px`;
    ghost.style.top = `${rect.top}px`;
    document.body.appendChild(ghost);
    return ghost;
  }

  function updateCustomOverviewDragGhost(drag, event) {
    if (!drag || !drag.ghost) return;
    drag.ghost.style.transform = `translate(${event.clientX - drag.startX}px, ${event.clientY - drag.startY}px)`;
  }

  function clearCustomOverviewDragGhost(drag = customOverviewDrag) {
    if (!drag) return;
    if (drag.sourceEls) drag.sourceEls.forEach(el => el.classList.remove('is-overview-drag-source'));
    drag.sourceEl?.classList.remove('is-overview-drag-source');
    if (drag.ghost) drag.ghost.remove();
  }

  function bindOverviewDrag() {
    const haltOverviewEvent = event => {
      event.preventDefault();
      event.stopPropagation();
      if (event.stopImmediatePropagation) event.stopImmediatePropagation();
    };

    const isOverviewPassthroughTarget = event => {
      const target = event.target;
      if (target && target.closest && target.closest([
        '.controls',
        '.navigate-left',
        '.navigate-right',
        '.navigate-up',
        '.navigate-down',
        '#overviewHScrollbar',
        '#overviewVScrollbar',
        '#overviewChrome',
        '#controlChrome',
        '#editorChrome',
        '.mode-switch',
        'button',
        'input',
        'select',
        'textarea',
        'a'
      ].join(','))) {
        return true;
      }
      const x = event.clientX;
      const y = event.clientY;
      if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
      return [overviewHScrollbar, overviewVScrollbar].some(el => {
        if (!el || el.hidden) return false;
        const rect = el.getBoundingClientRect();
        return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
      });
    };

    const startOverviewDrag = event => {
      if (!isRevealEditOverviewActive()) return false;
      if (isOverviewPassthroughTarget(event)) return false;
      const section = (event.target.closest && event.target.closest('section.asm-slide')) || overviewSlideFromPoint(event.clientX, event.clientY);
      if (!section || event.button !== 0) return false;
      haltOverviewEvent(event);
      if (pointerDrag) return true;
      draggedSlideId = section.dataset.slideId;
      pointerDrag = {
        sourceId: section.dataset.slideId,
        sourceEl: section,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        active: false
      };
      overviewEventShield?.classList.add('is-dragging');
      if (event.pointerId != null && slidesRoot.setPointerCapture) {
        try {
          slidesRoot.setPointerCapture(event.pointerId);
        } catch (err) {
          // Capture is best-effort; document-level listeners keep the drag alive.
        }
      }
      return true;
    };

    const updateOverviewDrag = event => {
      if (!pointerDrag || !isRevealEditOverviewActive()) return false;
      if (pointerDrag.pointerId != null && event.pointerId != null && event.pointerId !== pointerDrag.pointerId) return false;
      haltOverviewEvent(event);
      const moved = Math.abs(event.clientX - pointerDrag.startX) + Math.abs(event.clientY - pointerDrag.startY);
      if (moved < 8) return true;
      if (!pointerDrag.active) {
        pointerDrag.active = true;
        pointerDrag.sourceEl?.classList.add('is-overview-drag-source');
        pointerDrag.ghost = createOverviewDragGhost(pointerDrag.sourceEl);
      }
      updateOverviewDragGhost(pointerDrag, event);
      const candidate = overviewDropCandidate(event.clientX, event.clientY, pointerDrag.sourceId);
      if (!candidate) {
        clearDropPreview();
        return true;
      }
      showDropPreview(candidate);
      return true;
    };

    const endOverviewDrag = event => {
      if (!pointerDrag) return false;
      if (pointerDrag.pointerId != null && event.pointerId != null && event.pointerId !== pointerDrag.pointerId) return false;
      haltOverviewEvent(event);
      const drag = pointerDrag;
      pointerDrag = null;
      draggedSlideId = null;
      clearDropPreview();
      clearOverviewDragVisuals(drag);
      overviewEventShield?.classList.remove('is-dragging');
      if (event.pointerId != null && slidesRoot.releasePointerCapture) {
        try {
          slidesRoot.releasePointerCapture(event.pointerId);
        } catch (err) {
          // The pointer may already have been released by the browser.
        }
      }
      if (!drag.active || !isRevealEditOverviewActive()) {
        suppressOverviewClick = true;
        setTimeout(() => {
          suppressOverviewClick = false;
        }, 120);
        return true;
      }
      suppressOverviewClick = true;
      setTimeout(() => {
        suppressOverviewClick = false;
      }, 120);
      const candidate = overviewDropCandidate(event.clientX, event.clientY, drag.sourceId);
      if (!candidate) {
        return true;
      }
      if (candidate.noOp) return true;
      moveSlide(drag.sourceId, candidate.section.dataset.slideId, candidate.side, { selectMoved: false });
      return true;
    };

    slidesRoot.addEventListener('click', event => {
      if (!isRevealEditOverviewActive()) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.stopImmediatePropagation) event.stopImmediatePropagation();
      suppressOverviewClick = false;
    }, true);

    slidesRoot.addEventListener('dragstart', event => {
      if (!isRevealEditOverviewActive()) return;
      haltOverviewEvent(event);
      draggedSlideId = null;
      clearDropPreview();
    });

    slidesRoot.addEventListener('dragover', event => {
      if (!isRevealEditOverviewActive()) return;
      haltOverviewEvent(event);
    });

    slidesRoot.addEventListener('dragleave', event => {
      if (!event.relatedTarget || !event.currentTarget.contains(event.relatedTarget)) clearDropPreview();
    });

    slidesRoot.addEventListener('drop', event => {
      if (!isRevealEditOverviewActive()) return;
      haltOverviewEvent(event);
      clearDropPreview();
      draggedSlideId = null;
    });

    slidesRoot.addEventListener('dragend', event => {
      if (isRevealEditOverviewActive()) haltOverviewEvent(event);
      draggedSlideId = null;
      clearDropPreview();
    });

    const handleOverviewWheel = event => {
      if (!isRevealEditOverviewActive()) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.stopImmediatePropagation) event.stopImmediatePropagation();
      const dominantDelta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
      const unit = event.deltaMode === 1 ? 28 : (event.deltaMode === 2 ? window.innerWidth : 1);
      if (event.buttons & 2) {
        overviewPanY = clampOverviewPanY(overviewPanY - dominantDelta * unit);
      } else {
        overviewPanX = clampOverviewPanX(overviewPanX - dominantDelta * unit);
      }
      applyOverviewPan();
      syncOverviewScrollbarPositions();
      syncOverviewRevealToPan();
    };

    document.addEventListener('wheel', handleOverviewWheel, { passive: false, capture: true });

    document.addEventListener('contextmenu', event => {
      if (!isRevealEditOverviewActive()) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.stopImmediatePropagation) event.stopImmediatePropagation();
    }, true);

    overviewHScrollbar?.addEventListener('scroll', () => {
      if (suppressOverviewScrollbar || !isRevealEditOverviewActive()) return;
      const range = overviewPanRangeX();
      overviewPanX = range.max - overviewHScrollbar.scrollLeft;
      overviewPanX = clampOverviewPanX(overviewPanX);
      applyOverviewPan();
      syncOverviewRevealToPan();
    });

    overviewVScrollbar?.addEventListener('scroll', () => {
      if (suppressOverviewScrollbar || !isRevealEditOverviewActive()) return;
      const range = overviewPanRangeY();
      overviewPanY = range.max - overviewVScrollbar.scrollTop;
      overviewPanY = clampOverviewPanY(overviewPanY);
      applyOverviewPan();
      syncOverviewRevealToPan();
    });

    slidesRoot.addEventListener('pointerdown', event => startOverviewDrag(event), true);
    overviewEventShield?.addEventListener('pointerdown', event => startOverviewDrag(event), true);
    window.addEventListener('pointerdown', event => startOverviewDrag(event), true);

    document.addEventListener('pointermove', event => updateOverviewDrag(event), true);
    window.addEventListener('pointermove', event => updateOverviewDrag(event), true);

    document.addEventListener('pointerup', event => endOverviewDrag(event), true);
    window.addEventListener('pointerup', event => endOverviewDrag(event), true);

    document.addEventListener('pointercancel', event => {
      if (!endOverviewDrag(event)) return;
      clearDropPreview();
    }, true);
    window.addEventListener('pointercancel', event => {
      if (!endOverviewDrag(event)) return;
      clearDropPreview();
    }, true);

    slidesRoot.addEventListener('mousedown', event => startOverviewDrag(event), true);
    overviewEventShield?.addEventListener('mousedown', event => startOverviewDrag(event), true);
    window.addEventListener('mousedown', event => startOverviewDrag(event), true);

    document.addEventListener('mousemove', event => updateOverviewDrag(event), true);
    window.addEventListener('mousemove', event => updateOverviewDrag(event), true);

    document.addEventListener('mouseup', event => endOverviewDrag(event), true);
    window.addEventListener('mouseup', event => endOverviewDrag(event), true);

    overviewEventShield?.addEventListener('click', event => {
      if (!isRevealEditOverviewActive()) return;
      haltOverviewEvent(event);
    }, true);

    window.addEventListener('click', event => {
      if (!suppressOverviewClick || !isRevealEditOverviewActive()) return;
      haltOverviewEvent(event);
      suppressOverviewClick = false;
    }, true);

    document.addEventListener('click', event => {
      if (!suppressOverviewClick || !isRevealEditOverviewActive()) return;
      haltOverviewEvent(event);
      suppressOverviewClick = false;
    }, true);
  }

  // -----------------------------------------------------------------------------
  // Reveal 原生總覽拖放與捲動
  // 原生 overview 需額外補償 Reveal transform；水平及垂直捲軸只改 pan，再同步最近頁面索引。
  // -----------------------------------------------------------------------------
  function overviewSlideFromPoint(x, y) {
    return document.elementsFromPoint(x, y).find(el => el.matches && el.matches('section.asm-slide'));
  }

  function nearestOverviewSlideFromPoint(x, y, sourceId) {
    const direct = overviewSlideFromPoint(x, y);
    if (direct) return direct;
    let best = null;
    document.querySelectorAll('section.asm-slide').forEach(section => {
      if (section.dataset.slideId === sourceId) return;
      const rect = section.getBoundingClientRect();
      const dx = x < rect.left ? rect.left - x : (x > rect.right ? x - rect.right : 0);
      const dy = y < rect.top ? rect.top - y : (y > rect.bottom ? y - rect.bottom : 0);
      const distance = dx * dx + dy * dy;
      if (!best || distance < best.distance) best = { section, distance };
    });
    if (!best) return null;
    const rect = best.section.getBoundingClientRect();
    const maxDistance = Math.max(80, Math.min(rect.width, rect.height) * 0.55);
    return best.distance <= maxDistance * maxDistance ? best.section : null;
  }

  function overviewDropCandidate(x, y, sourceId) {
    if (!sourceId) return null;
    const section = nearestOverviewSlideFromPoint(x, y, sourceId);
    if (!section) return null;
    const sideInfo = dropSideInfo({ clientX: x, clientY: y }, section);
    if (!sideInfo || sideInfo.distance > 0.5) return null;
    const side = sideInfo.side;
    const noOp = isNoOpSlideMove(sourceId, section.dataset.slideId, side);
    if (!noOp && !isValidSlideMove(sourceId, section.dataset.slideId, side)) return null;
    return { section, side, sourceId, noOp };
  }

  function isValidSlideMove(sourceId, targetId, side) {
    if (!sourceId || !targetId || sourceId === targetId) return false;
    const sourcePos = slidePositions.get(sourceId);
    const targetPos = slidePositions.get(targetId);
    if (!sourcePos || !targetPos) return false;
    if (isNoOpSlideMove(sourceId, targetId, side)) return false;
    return true;
  }

  function isNoOpSlideMove(sourceId, targetId, side) {
    if (!sourceId || !targetId) return false;
    if (sourceId === targetId) return true;
    const sourcePos = slidePositions.get(sourceId);
    const targetPos = slidePositions.get(targetId);
    if (!sourcePos || !targetPos) return false;
    if (side === 'up' || side === 'down') {
      if (sourcePos.h === targetPos.h) {
        if (side === 'up' && sourcePos.v === targetPos.v - 1) return true;
        if (side === 'down' && sourcePos.v === targetPos.v + 1) return true;
      }
      return false;
    }
    const sourceGroup = deck.groups[sourcePos.h];
    if (sourceGroup && sourceGroup.slides.length === 1) {
      if (side === 'left' && sourcePos.h === targetPos.h - 1) return true;
      if (side === 'right' && sourcePos.h === targetPos.h + 1) return true;
    }
    return false;
  }

  function dropSide(event, section) {
    return dropSideInfo(event, section).side;
  }

  function dropSideInfo(event, section) {
    const rect = section.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width;
    const y = (event.clientY - rect.top) / rect.height;
    if (!isTopOverviewSlide(section)) {
      const up = y;
      const down = 1 - y;
      return up <= down ? { side: 'up', distance: up } : { side: 'down', distance: down };
    }
    const left = x;
    const right = 1 - x;
    const up = y;
    const down = 1 - y;
    const min = Math.min(left, right, up, down);
    if (min === left) return { side: 'left', distance: left };
    if (min === right) return { side: 'right', distance: right };
    if (min === up) return { side: 'up', distance: up };
    return { side: 'down', distance: down };
  }

  function isTopOverviewSlide(section) {
    return Number(section.dataset.v || 0) === 0;
  }

  function showDropPreview(candidate) {
    clearDropPreview();
    const { section, side } = candidate;
    const line = ensureOverviewDropLine();
    const placeholderRect = placeOverviewDropPlaceholder(section, side);
    const rect = insertionLineRect(section, side, placeholderRect);
    const thickness = 6;
    if (side === 'up' || side === 'down') {
      line.style.left = `${rect.left}px`;
      line.style.top = `${rect.y - thickness / 2}px`;
      line.style.width = `${rect.width}px`;
      line.style.height = `${thickness}px`;
    } else {
      line.style.left = `${rect.x - thickness / 2}px`;
      line.style.top = `${rect.top}px`;
      line.style.width = `${thickness}px`;
      line.style.height = `${rect.height}px`;
    }
    line.style.display = 'block';
    dropPreview = { section, side };
  }

  function insertionLineRect(section, side, placeholderRect) {
    const rect = section.getBoundingClientRect();
    const overhang = 14;

    if (side === 'up' || side === 'down') {
      const y = side === 'up'
        ? (placeholderRect.bottom + rect.top) / 2
        : (rect.bottom + placeholderRect.top) / 2;
      const left = Math.min(rect.left, placeholderRect.left) - overhang;
      const right = Math.max(rect.right, placeholderRect.right) + overhang;
      return {
        left,
        y,
        width: right - left
      };
    }

    const x = side === 'left'
      ? (placeholderRect.right + rect.left) / 2
      : (rect.right + placeholderRect.left) / 2;
    const top = Math.min(rect.top, placeholderRect.top) - overhang;
    const bottom = Math.max(rect.bottom, placeholderRect.bottom) + overhang;
    return {
      x,
      top,
      height: Math.max(12, bottom - top)
    };
  }

  function placeOverviewDropPlaceholder(section, side) {
    const rect = section.getBoundingClientRect();
    const placeholder = ensureOverviewDropPlaceholder();
    const gapX = overviewSlideGap('x');
    const gapY = overviewSlideGap('y', Number(section.dataset.h || 0));
    let left = rect.left;
    let top = rect.top;
    if (side === 'left') left = rect.left - gapX - rect.width;
    if (side === 'right') left = rect.right + gapX;
    if (side === 'up') top = rect.top - gapY - rect.height;
    if (side === 'down') top = rect.bottom + gapY;
    placeholder.style.left = `${left}px`;
    placeholder.style.top = `${top}px`;
    placeholder.style.width = `${rect.width}px`;
    placeholder.style.height = `${rect.height}px`;
    return placeholder.getBoundingClientRect();
  }

  function ensureOverviewDropPlaceholder() {
    if (!overviewDropPlaceholder) {
      overviewDropPlaceholder = document.createElement('div');
      overviewDropPlaceholder.className = 'overview-drop-placeholder';
      overviewDropPlaceholder.setAttribute('aria-hidden', 'true');
      document.body.appendChild(overviewDropPlaceholder);
    }
    return overviewDropPlaceholder;
  }

  function groupBounds(h, excludedId = null) {
    const sections = Array.from(document.querySelectorAll(`section.asm-slide[data-h="${h}"]`))
      .filter(section => section.dataset.slideId !== excludedId)
      .filter(section => {
        const rect = section.getBoundingClientRect();
        return rect.width > 1 && rect.height > 1;
      });
    if (!sections.length) return null;
    const rects = sections.map(section => section.getBoundingClientRect());
    const left = Math.min(...rects.map(rect => rect.left));
    const right = Math.max(...rects.map(rect => rect.right));
    const top = Math.min(...rects.map(rect => rect.top));
    const bottom = Math.max(...rects.map(rect => rect.bottom));
    return { left, right, top, bottom, width: right - left, height: bottom - top };
  }

  function overviewSlideGap(axis, h = null, excludedId = null) {
    const intervals = axis === 'x'
      ? deck.groups.map((group, index) => groupBounds(index, excludedId)).filter(Boolean).map(bounds => ({ start: bounds.left, end: bounds.right }))
      : Array.from(document.querySelectorAll(`section.asm-slide[data-h="${h}"]`))
        .filter(section => section.dataset.slideId !== excludedId)
        .map(section => {
          const rect = section.getBoundingClientRect();
          return { start: rect.top, end: rect.bottom };
        })
        .filter(interval => interval.end - interval.start > 1);
    intervals.sort((a, b) => a.start - b.start);
    let gap = Infinity;
    for (let index = 1; index < intervals.length; index += 1) {
      const currentGap = intervals[index].start - intervals[index - 1].end;
      if (currentGap > 0.5 && currentGap < gap) gap = currentGap;
    }
    if (Number.isFinite(gap)) return gap;
    const fallbackSize = intervals[0] ? Math.max(6, (intervals[0].end - intervals[0].start) * 0.055) : 10;
    return fallbackSize;
  }

  function clampOverviewPanX(nextPanX) {
    const range = overviewPanRangeX();
    return Math.max(range.min, Math.min(range.max, nextPanX));
  }

  function clampOverviewPanY(nextPanY) {
    const range = overviewPanRangeY();
    return Math.max(range.min, Math.min(range.max, nextPanY));
  }

  function overviewPanRangeX() {
    const centers = overviewEdgeCenters();
    if (!centers) return { min: 0, max: 0 };
    const viewportCenter = window.innerWidth / 2;
    const min = overviewPanX + viewportCenter - centers.last;
    const max = overviewPanX + viewportCenter - centers.first;
    return min > max ? { min: max, max } : { min, max };
  }

  function overviewPanRangeY() {
    const centers = overviewVerticalEdgeCenters();
    if (!centers) return { min: 0, max: 0 };
    const viewportCenter = window.innerHeight / 2;
    const min = overviewPanY + viewportCenter - centers.last;
    const max = overviewPanY + viewportCenter - centers.first;
    return min > max ? { min: max, max } : { min, max };
  }

  function overviewEdgeCenters() {
    const groups = deck.groups
      .map((group, index) => ({ index, bounds: groupBounds(index) }))
      .filter(item => item.bounds);
    if (!groups.length) return null;
    groups.sort((a, b) => a.index - b.index);
    const first = groups[0].bounds;
    const last = groups[groups.length - 1].bounds;
    return {
      first: (first.left + first.right) / 2,
      last: (last.left + last.right) / 2
    };
  }

  function overviewVerticalEdgeCenters() {
    const sections = Array.from(document.querySelectorAll('section.asm-slide'))
      .map(section => ({ section, rect: section.getBoundingClientRect() }))
      .filter(item => item.rect.width > 1 && item.rect.height > 1)
      .sort((a, b) => a.rect.top - b.rect.top);
    if (!sections.length) return null;
    const first = sections[0].rect;
    const last = sections[sections.length - 1].rect;
    return {
      first: (first.top + first.bottom) / 2,
      last: (last.top + last.bottom) / 2
    };
  }

  function applyOverviewPan() {
    const active = reveal && reveal.isOverview && reveal.isOverview();
    slidesRoot.style.marginLeft = active && overviewPanX ? `${overviewPanX}px` : '';
    slidesRoot.style.marginTop = active && overviewPanY ? `${overviewPanY}px` : '';
  }

  function syncOverviewRevealToPan() {
    if (!reveal || !reveal.isOverview || !reveal.isOverview() || pointerDrag) return;
    const target = nearestOverviewSlideToCenter();
    if (!target || (target.h === currentH && target.v === currentV)) return;
    currentH = target.h;
    currentV = target.v;
    syncOverviewClasses();
    syncOverviewControls();
  }

  function nearestOverviewSlideToCenter() {
    const viewportX = window.innerWidth / 2;
    const viewportY = window.innerHeight / 2;
    let best = null;
    document.querySelectorAll('section.asm-slide').forEach(section => {
      const rect = section.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1) return;
      const centerX = (rect.left + rect.right) / 2;
      const centerY = (rect.top + rect.bottom) / 2;
      const distance = Math.abs(centerX - viewportX) + Math.abs(centerY - viewportY) * 0.45;
      if (!best || distance < best.distance) {
        best = {
          h: Number(section.dataset.h || 0),
          v: Number(section.dataset.v || 0),
          distance
        };
      }
    });
    return best;
  }

  function syncOverviewClasses() {
    document.querySelectorAll('section.asm-slide').forEach(section => {
      const h = Number(section.dataset.h || 0);
      const v = Number(section.dataset.v || 0);
      section.classList.toggle('present', h === currentH && v === currentV);
      section.classList.toggle('past', h < currentH || (h === currentH && v < currentV));
      section.classList.toggle('future', h > currentH || (h === currentH && v > currentV));
    });
  }

  function syncOverviewControls() {
    const left = document.querySelector('.navigate-left');
    const right = document.querySelector('.navigate-right');
    const up = document.querySelector('.navigate-up');
    const down = document.querySelector('.navigate-down');
    const hasLeft = currentH > 0;
    const hasRight = currentH < deck.groups.length - 1;
    const group = deck.groups[currentH];
    const hasUp = currentV > 0;
    const hasDown = !!group && currentV < group.slides.length - 1;
    setControlEnabled(left, hasLeft);
    setControlEnabled(right, hasRight);
    setControlEnabled(up, hasUp);
    setControlEnabled(down, hasDown);
  }

  function setControlEnabled(el, enabled) {
    if (!el) return;
    el.classList.toggle('enabled', enabled);
    if (!enabled) el.classList.remove('highlight');
    el.setAttribute('aria-disabled', enabled ? 'false' : 'true');
  }

  function setOverviewScrollbarsVisible(visible) {
    if (overviewHScrollbar) overviewHScrollbar.hidden = !visible;
    if (overviewVScrollbar) overviewVScrollbar.hidden = !visible;
  }

  function setOverviewShieldVisible(visible) {
    if (!overviewEventShield) return;
    overviewEventShield.hidden = !visible;
    if (!visible) overviewEventShield.classList.remove('is-dragging');
  }

  function refreshOverviewScrollbars() {
    if (!reveal || !reveal.isOverview || !reveal.isOverview()) {
      setOverviewScrollbarsVisible(false);
      return;
    }
    setOverviewScrollbarsVisible(true);
    const xRange = overviewPanRangeX();
    const yRange = overviewPanRangeY();
    const xScrollable = Math.max(1, xRange.max - xRange.min);
    const yScrollable = Math.max(1, yRange.max - yRange.min);
    if (overviewHScrollContent && overviewHScrollbar) {
      overviewHScrollContent.style.width = `${Math.ceil(overviewHScrollbar.clientWidth + xScrollable)}px`;
    }
    if (overviewVScrollContent && overviewVScrollbar) {
      overviewVScrollContent.style.height = `${Math.ceil(overviewVScrollbar.clientHeight + yScrollable)}px`;
    }
    syncOverviewScrollbarPositions();
  }

  function syncOverviewScrollbarPositions() {
    if (!overviewHScrollbar || !overviewVScrollbar) return;
    const xRange = overviewPanRangeX();
    const yRange = overviewPanRangeY();
    suppressOverviewScrollbar = true;
    overviewHScrollbar.scrollLeft = Math.max(0, xRange.max - overviewPanX);
    overviewVScrollbar.scrollTop = Math.max(0, yRange.max - overviewPanY);
    requestAnimationFrame(() => {
      suppressOverviewScrollbar = false;
    });
  }

  function clearDropPreview() {
    if (overviewDropLine) overviewDropLine.style.display = 'none';
    if (overviewDropPlaceholder) {
      overviewDropPlaceholder.remove();
      overviewDropPlaceholder = null;
    }
    dropPreview = null;
  }

  function ensureOverviewDropLine() {
    if (!overviewDropLine) {
      overviewDropLine = document.createElement('div');
      overviewDropLine.className = 'overview-drop-line';
      document.body.appendChild(overviewDropLine);
    }
    return overviewDropLine;
  }

  function createOverviewDragGhost(section) {
    if (!section) return null;
    const rect = section.getBoundingClientRect();
    const slide = deck.groups.flatMap(group => group.slides).find(item => item.id === section.dataset.slideId);
    const ghost = document.createElement('div');
    ghost.className = 'overview-drag-ghost overview-static-drag-ghost';
    ghost.dataset.previewMode = 'thumbnail';
    ghost.setAttribute('aria-hidden', 'true');
    const image = document.createElement('img');
    image.className = 'overview-drag-snapshot';
    image.alt = '';
    image.draggable = false;
    image.src = slideOrderThumbnailEntry(slide)?.src || slideCanvasDataUrl(slide);
    ghost.appendChild(image);
    ghost.style.left = `${rect.left}px`;
    ghost.style.top = `${rect.top}px`;
    ghost.style.width = `${rect.width}px`;
    ghost.style.height = `${rect.height}px`;
    document.body.appendChild(ghost);
    ensureSlideOrderThumbnail(slide).then(src => {
      if (image.isConnected) image.src = src;
    });
    return ghost;
  }

  function updateOverviewDragGhost(drag, event) {
    if (!drag || !drag.ghost) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    drag.ghost.style.transform = `translate(${dx}px, ${dy}px)`;
  }

  function clearOverviewDragVisuals(drag) {
    if (!drag) return;
    drag.sourceEl?.classList.remove('is-overview-drag-source');
    if (drag.ghost) drag.ghost.remove();
  }

  // -----------------------------------------------------------------------------
  // 診斷資訊與啟動流程
  // 診斷只讀目前 deck/DOM 供開發檢查；bootstrap 依序載入來源、建立 Reveal、接線事件並啟動儲存。
  // -----------------------------------------------------------------------------
  function debugNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.round(number * 100) / 100 : null;
  }

  function debugPreview(value, limit = 120) {
    if (typeof value !== 'string') return '';
    const preview = value.replace(/\s+/g, ' ').trim();
    return preview.length > limit ? `${preview.slice(0, limit)}...` : preview;
  }

  function debugAnimation(source = {}) {
    const animation = normalizeAnimationSettings(source);
    return {
      transitionId: animation.transitionId,
      fragmentEnabled: animation.fragmentEnabled,
      fragmentStyle: animation.fragmentStyle,
      fragmentIndex: animation.fragmentIndex
    };
  }

  function debugFabricObject(savedObject, runtimeObject, index, isSelected) {
    const source = runtimeObject || savedObject || {};
    return {
      index,
      type: source.type || savedObject?.type || 'unknown',
      textPreview: debugPreview(source.text || savedObject?.text),
      position: {
        left: debugNumber(source.left),
        top: debugNumber(source.top),
        angle: debugNumber(source.angle)
      },
      size: {
        width: debugNumber(source.width),
        height: debugNumber(source.height),
        radius: debugNumber(source.radius),
        scaleX: debugNumber(source.scaleX),
        scaleY: debugNumber(source.scaleY),
        strokeWidth: debugNumber(source.strokeWidth)
      },
      colors: {
        fill: source.fill ?? null,
        stroke: source.stroke ?? null
      },
      selected: !!isSelected,
      savedVisible: savedObject ? savedObject.visible !== false : null,
      runtimeVisible: runtimeObject ? runtimeObject.visible !== false : null,
      fragmentProxyId: source.fragmentProxyId || savedObject?.fragmentProxyId || '',
      animation: debugAnimation(source)
    };
  }

  function debugWidget(widget, index, layer) {
    const el = layer?.querySelector(`.slide-widget[data-widget-id="${widget.id}"]`);
    const style = el && getComputedStyle(el);
    return {
      index,
      id: widget.id,
      type: widget.type,
      position: {
        x: debugNumber(widget.x),
        y: debugNumber(widget.y)
      },
      size: {
        width: debugNumber(widget.w),
        height: debugNumber(widget.h),
        fontSize: debugNumber(widget.fontSize)
      },
      contentPreview: debugPreview(widget.content),
      focusLines: widget.type === 'code' ? widget.focusLines : undefined,
      showLineNumbers: widget.type === 'code' ? widget.showLineNumbers : undefined,
      selected: widget.id === selectedWidgetId || !!el?.classList.contains('is-selected'),
      runtime: el ? {
        display: style.display,
        visibility: style.visibility,
        opacity: style.opacity,
        fragmentVisible: el.classList.contains('visible')
      } : null,
      animation: debugAnimation(widget)
    };
  }

  function getSelectedObjectInfo() {
    const revealIndices = reveal && reveal.getIndices ? reveal.getIndices() : null;
    const slide = getSlide();
    const context = {
      generatedAt: new Date().toISOString(),
      chapter: currentH + 1,
      slideInChapter: currentV + 1,
      h: currentH,
      v: currentV,
      slideId: slide?.id || null,
      revealIndices
    };
    if (!slide) return { context, selected: null };

    if (selectedWidgetId) {
      const widgets = normalizeWidgets(slide.widgets);
      const index = widgets.findIndex(widget => widget.id === selectedWidgetId);
      const widget = widgets[index];
      const layer = document.querySelector(`.widget-layer[data-slide-id="${slide.id}"]`);
      return {
        context,
        selected: widget ? {
          kind: 'widget',
          ...debugWidget(widget, index, layer)
        } : null
      };
    }

    const canvas = currentFabricCanvas();
    const runtimeObject = canvas?.getActiveObject();
    if (!runtimeObject || runtimeObject.type === 'activeSelection') {
      return {
        context,
        selected: runtimeObject?.type === 'activeSelection'
          ? { kind: 'fabric-active-selection', count: canvas.getActiveObjects().length }
          : null
      };
    }
    const runtimeObjects = canvas.getObjects();
    const savedObjects = (slide.canvas && slide.canvas.objects) || [];
    const index = runtimeObjects.indexOf(runtimeObject);
    const savedObject = savedObjects.find(obj => obj.fragmentProxyId && obj.fragmentProxyId === runtimeObject.fragmentProxyId)
      || savedObjects[index];
    return {
      context,
      selected: {
        kind: 'fabric',
        ...debugFabricObject(savedObject, runtimeObject, index, true)
      }
    };
  }

  function logSelectedObjectInfo() {
    return getSelectedObjectInfo();
  }

  window.asmDebugSelected = logSelectedObjectInfo;
  window.asmDebugSelectedText = () => JSON.stringify(getSelectedObjectInfo(), null, 2);
  window.asmTtsDebug = {
    parseScript: parseTtsScript,
    automaticScript: () => automaticTtsScript(getSlide()),
    narration: () => narrationForSlide(getSlide())
  };

  function updateDiagnostics() {
    const totalObjects = deck.groups.reduce((sum, group) => {
      return sum + group.slides.reduce((slideSum, slide) => {
        return slideSum + (((slide.canvas || {}).objects || []).length);
      }, 0);
    }, 0);
    const totalWidgets = deck.groups.reduce((sum, group) => {
      return sum + group.slides.reduce((slideSum, slide) => slideSum + normalizeWidgets(slide.widgets).length, 0);
    }, 0);
    const totalAlgorithmSlides = deck.groups.reduce((sum, group) => {
      return sum + group.slides.filter(slide => slide.kind === 'algorithm-animation').length;
    }, 0);
    document.body.dataset.slideCount = String(totalSlides());
    document.body.dataset.groupCount = String(deck.groups.length);
    document.body.dataset.fabricObjectCount = String(totalObjects);
    document.body.dataset.widgetCount = String(totalWidgets);
    document.body.dataset.algorithmSlideCount = String(totalAlgorithmSlides);
    document.body.dataset.historyIndex = String(historyIndex);
    document.body.dataset.historyLength = String(history.length);
  }

  function initReveal() {
    reveal = window.Reveal;
    const localMathPlugin = {
      id: 'katex',
      init(instance) {
        instance.on('ready', () => {
          window.renderMathInElement?.(instance.getSlidesElement(), {
            delimiters: [
              { left: '$$', right: '$$', display: true },
              { left: '$', right: '$', display: false },
              { left: '\\(', right: '\\)', display: false },
              { left: '\\[', right: '\\]', display: true }
            ],
            ignoredClasses: ['latex-content']
          });
          instance.layout();
        });
      }
    };
    reveal.initialize({
      hash: false,
      controls: true,
      progress: true,
      mouseWheel: false,
      overview: true,
      center: false,
      width: SLIDE_W,
      height: SLIDE_H,
      margin: 0.05,
      transition: 'slide',
      scrollActivationWidth: null,
      keyboard: {
        37: () => reveal.left(),
        38: () => reveal.up(),
        39: () => reveal.right(),
        40: () => reveal.down()
      },
      plugins: [
        window.RevealNotes,
        window.RevealSearch,
        window.RevealHighlight,
        window.katex && localMathPlugin
      ].filter(Boolean)
    }).then(() => {
      revealReady = true;
      reveal.slide(currentH, currentV);
      window.ASMSlidePresentation.install({ reveal,
        groupSizes: () => deck.groups.map(group => group.slides.length),
        overviewOpen: () => customOverviewOpen });
      rememberSlidePosition();
      scheduleCurrentSlideCodeFocus();
      scheduleFabricResolution();
      reveal.on('resize', scheduleFabricResolution);
      window.addEventListener('resize', scheduleFabricResolution);
      document.body.dataset.revealPlugins = Object.keys(reveal.getPlugins ? reveal.getPlugins() : {}).join(',');
      reveal.on('slidechanged', event => {
        if (pointerDrag) return;
        clearSlideObjectSelection();
        currentH = event.indexh;
        currentV = event.indexv || 0;
        rememberSlidePosition();
        updateGroupSelectionOverlay();
        prioritizeProgressiveRebuild(currentH, currentV);
        scheduleFabricResolution();
        scheduleCurrentSlideCodeFocus();
        updateAlgorithmEditButton();
        refreshFabricFragmentVisibility();
        handleTtsSlideChanged();
        syncAlgorithmFrameVisibility();
        nextVideoVisit();
        syncVideoPlayback();
        scheduleVisibleLatexAutoSize(event.currentSlide);
      });
      ['overviewshown', 'overviewhidden', 'fragmentshown', 'fragmenthidden'].forEach(name => reveal.on(name, syncVideoPlayback));
      reveal.on('autoanimate', animateSlideAutoTransition);
      reveal.on('overviewhidden', scheduleFabricResolution);
      reveal.on('slidetransitionend', scheduleCurrentSlideCodeFocus);
      reveal.on('slidetransitionend', () => scheduleFabricResolution(true));
      reveal.on('overviewhidden', scheduleCurrentSlideCodeFocus);
      reveal.on('fragmentshown', refreshFabricFragmentVisibility);
      reveal.on('fragmenthidden', refreshFabricFragmentVisibility);
      bindOverviewEvents();
      syncAlgorithmFrameVisibility();
      refreshRevealWidgets();
      document.fonts?.ready.then(() => {
        scheduleVisibleLatexAutoSize();
        scheduleTextRelayoutForFonts();
      });
    });
  }

  async function bootstrap() {
    try {
      if (sampleId) {
        try { await draftStore.deleteDeck(DRAFT_KEY); localStorage.removeItem(`${DRAFT_KEY}:cover`); }
        catch (error) { console.warn('無法清理舊範例副本，仍載入官方範例', error); }
      }
      const localDeck = sampleId ? null : await draftStore.loadDeck(DRAFT_KEY,
        !deckUid && !shareToken ? [STORAGE_KEY, OLD_STORAGE_KEY] : [], { lazyTraces: true });
      if (localDeck) deck = normalizeDeck(await traceStore.detachDeck(localDeck));
      await loadCloudDeck(localDeck);
      const importId = pendingWorkspaceImport;
      if (importId && deckUid) {
        const file = await window.ASMDeckFileDrop.get(importId);
        if (!file) throw new Error('待匯入的檔案不存在，請從工作區重新拖入');
        if (!await importDeckJsonFile(file)) throw new Error('投影片匯入未完成，請重試');
      }
    } catch (err) {
      console.error('Cloud deck initialization failed', err);
      setCloudStatus('error', `載入失敗：${err.message}`);
      // Never overwrite an unreadable or unmigrated draft with a default deck.
      return;
    }

    bindChrome();
    bindVideoControls();
    bindSlideDrop();
    window.ASMDeckFileDrop.bind({
      selector: '#importDeckBtn, #addSlideBtn, #overviewAddSlideBtn, .slide-edge-add',
      allowed: () => sharedAccess !== 'view',
      onFile: importDeckJsonFile,
      onError: error => setCloudStatus('error', `匯入失敗：${error.message}`)
    });
    bindCustomOverview();
    bindOverviewDrag();
    window.addEventListener('beforeunload', () => { rememberSlidePosition(); stopTtsPlayback(); });
    restoreSlidePosition();
    const preparation = pendingProgressiveRebuild || { mode: 'load' };
    pendingProgressiveRebuild = null;
    startProgressiveDeckRebuild(preparation);
    renderDeck();
    updateAlgorithmEditButton();
    initReveal();
    // A large prebuilt trace may take time to write to IndexedDB. Start the
    // presentation immediately; saveDeck still reports the actual write result.
    const initialSave = saveDeck({ history: false, cloud: false });
    pushHistorySnapshot();
    compactDeckImages();
    await initialSave;
    await window.ASMDeck.clearCache();
  }

  window.addEventListener('blur', rememberTextInputBeforeWindowBlur);
  window.addEventListener('focus', restoreTextInputAfterWindowFocus);
  window.addEventListener('focus', async () => {
    try {
      const previous = window.ASMTraceProvenance.generationFingerprint;
      await window.ASMTraceVersionCheck.check({ force: true });
      if (previous && previous !== window.ASMTraceProvenance.generationFingerprint) {
        for (const { slide } of orderedDeckSlides()) if (slide.animation) {
          traceRefreshStates.set(slide.animation, { kind: 'outdated', message: '引擎已更新，動畫將於開啟時重新載入' });
        }
        renderCloudStatus();
        for (const frame of document.querySelectorAll('.algorithm-slide-frame')) {
          if (algorithmFrameIsCurrent(frame) && frame.src.includes('asmEmbed=')) {
            await sendAlgorithmAnimationToFrame(frame, getSlideById(frame.dataset.slideId));
          }
        }
        if (editingAlgorithmFrame) {
          await sendAlgorithmAnimationToFrame(editingAlgorithmFrame, getSlideById(editingAlgorithmSlideId));
        }
      }
    } catch (error) { setCloudStatus('error', error.message); }
  });

  bootstrap();
})();
