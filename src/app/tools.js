import { SceneDirector } from '../scenes/director.js';
import { getSelectedEntityContext } from '../data/contextStore.js';
import { LAYER_RESTORE_ORIGINS } from '../data/layerState.js';
import { worldClock } from '../time/worldClock.js';
import { createSmartLayersController } from '../smartLayers/controller.js';
import {
  isCoreSmartLayersPaused,
  observeCoreSmartLayersPause,
} from './smartLayersPause.js';
import { shouldShowFirstRun } from '../firstRunExperience.js';
import { initLocalShell } from '../local/shell.js';
import { initAnnotations } from '../annotations/index.js';
import { initDrawTool } from '../annotations/drawTool.js';
import { initGeoFileImport } from '../ui/geoFileImport.js';
import { useDisplayStore } from '../ui/stores/display.js';
import { applicationPinia } from '../ui/vueRuntime.js';
import { initImageryBoxTool } from '../ui/imageryBoxTool.js';
import { createRecentImageryPanel } from '../ui/recentImagery.js';
import { initGevVoiceCommands } from '../voice/gevRealtime.js';
import { installViews, isEmbeddedInline } from './embed.js';
import {
  installScopeMask,
  destroyScopeMask,
  isScopeMaskEnabled,
} from '../scopeMask.js';
import { KEYHOLE_OUTER_RADIUS } from '../celestialRing.js';
import { installGlobeInViewRecovery } from './viewer.js';
import { installLayerReleaseTrim } from '../sceneCommandRelease.js';
import {
  installRenderGovernor,
  getRenderGovernorDiagnostics,
  governorRequestRender,
  holdContinuousRender,
  releaseContinuousRender,
} from '../renderGovernor.js';

const RAD_TO_DEG = 180 / Math.PI;

function adaptCesiumCameraForSmartLayers(viewer) {
  const camera = viewer?.camera;
  return {
    get flying() {
      return Boolean(camera?._currentFlight);
    },
    pose() {
      const carto = camera?.positionCartographic;
      if (!carto) return null;
      return {
        lat: carto.latitude * RAD_TO_DEG,
        lon: carto.longitude * RAD_TO_DEG,
        height: carto.height,
      };
    },
    viewRectangle() {
      const rect = camera?.computeViewRectangle?.();
      if (!rect) return null;
      return {
        west: rect.west * RAD_TO_DEG,
        south: rect.south * RAD_TO_DEG,
        east: rect.east * RAD_TO_DEG,
        north: rect.north * RAD_TO_DEG,
      };
    },
    on(event, listener) {
      const signal =
        event === 'moveStart'
          ? camera?.moveStart
          : event === 'moveEnd'
            ? camera?.moveEnd
            : event === 'changed'
              ? camera?.changed
              : null;
      if (!signal || typeof signal.addEventListener !== 'function') {
        return () => {};
      }
      const remove = signal.addEventListener(listener);
      return () => {
        if (typeof remove === 'function') remove();
        else signal.removeEventListener?.(listener);
      };
    },
  };
}

/** Attach scene tools, rendering listeners and the application debug handle. */
export function createApplicationTools({
  scene,
  controls,
  data,
  loadingScreen,
  placeSearch,
  voice = {},
  startChrome,
  onSceneDirector,
  sceneDataPacks,
  smartLayers = false,
  signal,
  defer,
}) {
  const { viewer, tileset, mapStackController, operations } = scene;
  const { styleManager, weatherEffects, cockpitCloudEffects } = controls;
  const { dataManager } = data;
  const sceneDirector = new SceneDirector(viewer, styleManager, dataManager, {
    dataPacks: sceneDataPacks,
    isMapStackAvailable: (id) =>
      mapStackController?.isStackAvailable(id) === true,
  });
  dataManager.layers
    .get('bhote-koshi-2026')
    ?.module.attachSceneController(sceneDirector);
  defer(() => sceneDirector.destroy());
  defer(
    installGlobeInViewRecovery(viewer, {
      // The scope mask hides everything outside its keyhole.
      keyholeRadius: () => (isScopeMaskEnabled() ? KEYHOLE_OUTER_RADIUS : 0),
      // An authored scene frames its own shots, holds included.
      paused: () => sceneDirector.running,
    }),
  );
  onSceneDirector?.(sceneDirector);
  let smartLayersController = null;
  if (smartLayers) {
    const smartHost = typeof smartLayers === 'object' ? smartLayers : {};
    const hasRealShareState = () =>
      Boolean(
        styleManager._initialShareState &&
        styleManager._initialShareState.layerOrigin !==
          LAYER_RESTORE_ORIGINS.local,
      );
    let initialSharePending = hasRealShareState();
    const isCorePaused = () =>
      isCoreSmartLayersPaused({
        doc: document,
        styleManager,
        sceneDirector,
        openingPlaying: smartHost.openingPlaying,
        isSpotlightActive: smartHost.isSpotlightActive,
        isEmbeddedInline,
        initialSharePending: () => initialSharePending,
      });
    const protectedLayerIds = () => {
      const ids = new Set();
      const selected = getSelectedEntityContext({ dataManager });
      if (selected?.layerId) ids.add(selected.layerId);
      return ids;
    };
    smartLayersController = createSmartLayersController({
      manager: dataManager,
      camera: adaptCesiumCameraForSmartLayers(viewer),
      clock: worldClock,
      paused: isCorePaused,
      selectionLayerId: protectedLayerIds,
      startLayerIds: styleManager._shareRestoration?._startLayers ?? [],
      hasShareState: hasRealShareState,
      host: smartHost,
    });
    const onInitialShareSettled = () => {
      initialSharePending = false;
      smartLayersController.notifyInitialShareRestoreSettled();
    };
    const onNavShareSettled = (event) => {
      const detail = event?.detail;
      const isShare =
        typeof detail?.dormantShare === 'boolean'
          ? detail.dormantShare
          : detail?.layerOrigin !== LAYER_RESTORE_ORIGINS.local;
      smartLayersController.notifyNavigationRestoreSettled({ isShare });
    };
    const onGlobeReset = () => {
      smartLayersController.notifyGlobeReset();
    };
    void Promise.resolve(styleManager.initialRestorePromise).finally(
      onInitialShareSettled,
    );
    window.addEventListener(
      'gev:share-navigation-restore-settled',
      onNavShareSettled,
    );
    window.addEventListener('gev:globe-reset', onGlobeReset);
    const stopCorePauseObservers = observeCoreSmartLayersPause({
      doc: document,
      subscribeOpeningState: smartHost.subscribeOpeningState,
      subscribeSpotlight: smartHost.subscribeSpotlight,
      onChange: () => smartLayersController.syncPause(),
    });
    defer(() => {
      stopCorePauseObservers();
      window.removeEventListener(
        'gev:share-navigation-restore-settled',
        onNavShareSettled,
      );
      window.removeEventListener('gev:globe-reset', onGlobeReset);
      smartLayersController.destroy();
    });
  }
  const annotations = initAnnotations({
    viewer,
    tileset,
    placeSearch,
    resolver: operations.annotationResolver,
  });
  defer(() => {
    if (window.__gevAnnotations === annotations) delete window.__gevAnnotations;
    annotations.destroy();
  });
  const displayStore = useDisplayStore(applicationPinia());
  // The Display panel's controls answer through the store; returns the
  // disconnect.
  const connectDisplay = (actions) => {
    const token = displayStore.connect(actions);
    return () => displayStore.detach(token);
  };
  // UTILITIES ▸ Draw: the same whiteboard, drawn by hand. It claims the pointer
  // while a session is open, so its teardown belongs to the application
  // lifetime rather than to whoever last pressed the button. A row's fly-to
  // goes through the shell's navigation policy, as Import's does.
  const drawTool = initDrawTool({
    viewer,
    annotations,
    navigation: styleManager,
    publish: (view) => displayStore.publishDraw(view),
    connect: connectDisplay,
  });
  defer(() => drawTool?.destroy());
  // UTILITIES ▸ Import: the person's own GeoJSON/KML/KMZ/GPX files, each its
  // own data source. They live for the page session, so the application
  // lifetime removes them and the drop listeners on the viewer container.
  const geoFileImport = initGeoFileImport({
    viewer,
    navigation: styleManager,
    ground: operations.surface?.groundFloor,
    subscribeMapSource: (listener) => mapStackController?.subscribe?.(listener),
    publish: (view) => displayStore.publishGeoImport(view),
    connect: connectDisplay,
  });
  defer(() => geoFileImport?.destroy());
  // DATA ▸ Recent Imagery: the box tool claims the pointer like Draw and the
  // panel lives on the right rail, so both belong to the application
  // lifetime. The tileset lets the layer drape while the globe is hidden.
  // Local awareness: details window, alert chip and the Local panel.
  defer(
    initLocalShell({
      viewer,
      dataManager,
      // Whether a share arrived with the page, settled by the controls
      // phase; the shell's first-visit dock must not sample the live
      // address bar, which the share writer rewrites during boot.
      hasShareState: styleManager.hasShareState,
      // Whether this visit's first-launch card is in play: its element
      // is in the page (the views mounted before the phases ran) and the
      // launcher's own show policy says it will be offered. The shell's
      // first-visit dock hangs on the card when it is, and applies at
      // boot only when no card is coming.
      firstRunInPlay:
        Boolean(document.getElementById('first-run-launcher')) &&
        shouldShowFirstRun({
          hasShareState: styleManager.hasShareState,
          location: window.location,
        }),
    }),
  );
  // Radar flood drapes the same way: on the tileset while the globe is hidden.
  dataManager.layers.get('sar-flood')?.module?.attachTileset?.(tileset);
  const recentImagery = dataManager.layers.get('recent-imagery')?.module;
  if (recentImagery) {
    recentImagery.attachTileset(tileset);
    const imageryBoxTool = initImageryBoxTool({
      viewer,
      onBox: (box) => recentImagery.setBox(box),
      onCancel: (reason, message, box) => {
        if (message) recentImagery.reportBoxRefusal(message, box);
      },
      onActive: (active) => recentImagery.setToolActive(active),
      // The tool takes Escape in a capture listener, so the panel's order
      // (clear a preview before cancelling the tool) is applied here.
      onEscape: () => recentImagery.clearPreview(),
    });
    // The readout mounts in its rail body through the layer panel, like the
    // weather readout.
    data.presentation.attachRecentImagery((container) =>
      createRecentImageryPanel({
        container,
        viewer,
        layer: recentImagery,
        tool: imageryBoxTool,
      }),
    );
    // The live gate's handle (scripts/qa-recent-imagery.mjs).
    const recentImageryHandle = { layer: recentImagery, tool: imageryBoxTool };
    window.__gevRecentImagery = recentImageryHandle;
    defer(() => {
      if (window.__gevRecentImagery === recentImageryHandle)
        delete window.__gevRecentImagery;
      data.presentation.attachRecentImagery(null);
      imageryBoxTool?.destroy();
    });
  }
  if (startChrome)
    defer(startChrome({ loadingScreen, styleManager, dataManager, signal }));
  // Idle render governor: flips the scene into requestRenderMode whenever
  // nothing animates per frame. Installed AFTER every module above has had
  // its chance to register pre-install holds. (perf wave 2)
  installRenderGovernor(viewer);
  // Cesium keeps a turned-off layer's draw commands (and so all its entities)
  // alive in reused per-pass arrays; trim them after each disable.
  defer(
    installLayerReleaseTrim({
      scene: viewer.scene,
      dataManager,
      requestRender: governorRequestRender,
    }),
  );

  // Install the explicit scope mask used by the DISPLAY controls.
  installScopeMask(viewer);
  defer(() => destroyScopeMask());

  // The follow camera recomputes the tracked target's dead-reckon position
  // every frame — tracking anything is a per-frame animation. (perf wave 2)
  const removeTrackingListener = viewer.trackedEntityChanged.addEventListener(
    () => {
      if (viewer.trackedEntity) holdContinuousRender('tracked-entity');
      else releaseContinuousRender('tracked-entity');
    },
  );

  // Hidden-state suspension (perf wave 2): when the window/tab is hidden,
  // stop the default render loop outright — a hidden canvas repaints for
  // nobody, and browser rAF throttling still lets throttled frames burn
  // GPU. Holder/data state is untouched, so return is seamless: restore
  // the loop, refresh the one DOM surface we gated, render a frame.
  const syncVisibilitySuspension = () => {
    // Closing the tab fires pagehide, which releases the viewer
    // (graphicsReset.js), before this visibilitychange: nothing to suspend.
    if (viewer.isDestroyed?.()) return;
    // A panel's host may report it hidden while it is on screen; the panel
    // keeps drawing itself (see keepPanelRendering in embed.js).
    const hidden = document.hidden && !isEmbeddedInline();
    viewer.useDefaultRenderLoop = !hidden;
    cockpitCloudEffects?.setSuspended?.(hidden);
    if (!hidden) {
      data.presentation.flushVisible();
      governorRequestRender('visibility-restore');
    }
  };
  document.addEventListener('visibilitychange', syncVisibilitySuspension);
  defer(() =>
    document.removeEventListener('visibilitychange', syncVisibilitySuspension),
  );
  defer(() => {
    removeTrackingListener();
    releaseContinuousRender('tracked-entity');
  });
  // Apply the CURRENT state too — bootstrap can complete while the tab is
  // already hidden, and waiting for the next transition would leave the
  // loop burning behind a hidden tab. (perf wave 2 fix)
  syncVisibilitySuspension();

  window.__godsEyeView = {
    viewer,
    styleManager,
    tileset,
    dataManager,
    sceneDirector,
    smartLayersController,
    mapStackController,
    annotations,
    weatherEffects,
    cockpitCloudEffects,
    getRenderGovernorDiagnostics,
    surfaceServices: operations.surface,
    requestRender: governorRequestRender,
  };
  const debug = window.__godsEyeView;
  defer(() => {
    if (window.__godsEyeView === debug) delete window.__godsEyeView;
  });
  const voiceCommands = initGevVoiceCommands({
    ...voice,
    floorServices: operations.surface.groundFloor,
    annotationResolver: operations.annotationResolver,
    searchNavigation: operations.searchAndFlyTo,
    signal,
    placeSearch,
    viewer,
    styleManager,
    dataManager,
    sceneDirector,
    annotations,
  });
  defer(() => {
    voiceCommands.stop({ removeUi: true });
    if (window.__gevVoiceCommands === voiceCommands)
      delete window.__gevVoiceCommands;
  });
  debug.voiceCommands = voiceCommands;
  defer(
    installViews({
      shell: styleManager,
      viewer,
      dataManager,
      run: (name, args) => voiceCommands.runner(name, args, { signal }),
      signal,
    }),
  );
  return { sceneDirector, smartLayersController, annotations, voiceCommands };
}
