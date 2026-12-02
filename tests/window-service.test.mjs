import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import path from "node:path";
import ts from "typescript";

const compiledWindowService = ts.transpileModule(
  readFileSync("electron/services/window-service.ts", "utf8"),
  {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  },
).outputText;

function loadWindowService(mocks = {}) {
  const module = { exports: {} };
  const defaultElectron = {
    BrowserWindow: class {},
    screen: new EventEmitter(),
  };
  const resolvedMocks = {
    electron: defaultElectron,
    "node:path": { default: path, ...path },
    "./window-ipc": { registerWindowIpcHandlers: () => {} },
    "./app-quit-state": { isAppQuitting: () => false, setAppIsQuitting: () => {} },
    "../utils/foreground-window": {
      captureForegroundWindow: () => null,
      readNativeHandle: () => null,
      restoreForegroundWindow: () => false,
    },
    ...mocks,
  };

  new Function("require", "module", "exports", compiledWindowService)(
    (name) => {
      if (name in resolvedMocks) return resolvedMocks[name];
      throw new Error(`Unexpected import in window-service.ts: ${name}`);
    },
    module,
    module.exports,
  );
  return module.exports;
}

test("calculatePanelBounds places panel near cursor and clamps inside monitor workArea", () => {
  const { calculatePanelBounds, PANEL_WIDTH, PANEL_HEIGHT } = loadWindowService();
  const primaryWorkArea = { x: 0, y: 0, width: 2560, height: 1392 };
  const secondaryWorkArea = { x: -1707, y: 0, width: 1707, height: 1019 };

  assert.deepEqual(calculatePanelBounds({ x: 200, y: 300 }, primaryWorkArea), {
    x: 212,
    y: 312,
    width: PANEL_WIDTH,
    height: PANEL_HEIGHT,
  });

  // Near bottom-right edge: flip left and up
  assert.deepEqual(calculatePanelBounds({ x: 2450, y: 1200 }, primaryWorkArea), {
    x: 2450 - PANEL_WIDTH - 12,
    y: 1200 - PANEL_HEIGHT - 12,
    width: PANEL_WIDTH,
    height: PANEL_HEIGHT,
  });

  // Secondary display with negative coordinates
  assert.deepEqual(calculatePanelBounds({ x: -1650, y: 50 }, secondaryWorkArea), {
    x: -1638,
    y: 62,
    width: PANEL_WIDTH,
    height: PANEL_HEIGHT,
  });

  // Clamped when workArea is smaller than panel or cursor is near top-left edge
  assert.deepEqual(
    calculatePanelBounds({ x: -1705, y: 10 }, { x: -1707, y: 0, width: 300, height: 400 }),
    {
      x: -1707,
      y: 0,
      width: PANEL_WIDTH,
      height: PANEL_HEIGHT,
    },
  );
});

test("applyFixedPanelBounds recovers from 150% -> 100% cross-DPI inflation in two passes", () => {
  const { applyFixedPanelBounds } = loadWindowService();
  const calls = [];
  let bounds = { x: -1607, y: 100, width: 380, height: 520 };
  let contentSize = [380, 520];
  let resizable = false;

  const win = {
    isDestroyed: () => false,
    getBounds: () => ({ ...bounds }),
    getContentSize: () => [...contentSize],
    isResizable: () => resizable,
    setResizable: (value) => {
      resizable = value;
      calls.push(["setResizable", value]);
    },
    setBounds: (next) => {
      calls.push(["setBounds", { ...next }]);
      const crossMonitor = bounds.x < 0 && next.x >= 0;
      if (crossMonitor) {
        // First move onto 100% monitor carries 1.5x physical pixels -> 570x780 DIP
        bounds = { x: next.x, y: next.y, width: 570, height: 780 };
        contentSize = [570, 780];
      } else {
        bounds = { ...next };
        contentSize = [next.width, next.height];
      }
    },
    setContentSize: (width, height) => {
      calls.push(["setContentSize", width, height]);
      contentSize = [width, height];
    },
  };

  applyFixedPanelBounds(win, { x: 100, y: 100, width: 380, height: 520 });

  assert.deepEqual(bounds, { x: 100, y: 100, width: 380, height: 520 });
  assert.deepEqual(contentSize, [380, 520]);
  assert.equal(win.isResizable(), false);
  assert.equal(
    calls.filter(([name]) => name === "setBounds").length,
    2,
  );
});

test("applyFixedPanelBounds recovers from 100% -> 150% shrinkage and handles contentSize fallback", () => {
  const { applyFixedPanelBounds } = loadWindowService();
  let bounds = { x: 100, y: 100, width: 380, height: 520 };
  let contentSize = [380, 520];
  let resizable = false;

  const win = {
    isDestroyed: () => false,
    getBounds: () => ({ ...bounds }),
    getContentSize: () => [...contentSize],
    isResizable: () => resizable,
    setResizable: (value) => {
      resizable = value;
    },
    setBounds: (next) => {
      const crossTo150 = bounds.x >= 0 && next.x < 0;
      if (crossTo150) {
        bounds = { x: next.x, y: next.y, width: 253, height: 347 };
        contentSize = [253, 347];
      } else if (!resizable) {
        // Simulate fixed-size flag blocking resize until setResizable(true) is applied
        bounds = { ...bounds, x: next.x, y: next.y };
      } else {
        bounds = { ...next };
        contentSize = [next.width, next.height];
      }
    },
    setContentSize: (width, height) => {
      contentSize = [width, height];
    },
  };

  applyFixedPanelBounds(win, { x: -1607, y: 100, width: 380, height: 520 });

  assert.deepEqual(bounds, { x: -1607, y: 100, width: 380, height: 520 });
  assert.deepEqual(contentSize, [380, 520]);
  assert.equal(win.isResizable(), false);
});

test("applyFixedPanelBounds avoids extra passes on same-DPI moves and restores resizable on throw", () => {
  const { applyFixedPanelBounds } = loadWindowService();
  let setBoundsCount = 0;
  const sameDpiWin = {
    isDestroyed: () => false,
    getBounds: () => ({ x: 200, y: 200, width: 380, height: 520 }),
    getContentSize: () => [380, 520],
    isResizable: () => false,
    setResizable: () => {
      throw new Error("should not toggle resizable when setBounds succeeds");
    },
    setBounds: () => {
      setBoundsCount += 1;
    },
    setContentSize: () => {},
  };

  applyFixedPanelBounds(sameDpiWin, { x: 200, y: 200, width: 380, height: 520 });
  assert.equal(setBoundsCount, 1);

  let resizable = false;
  let throwCount = 0;
  const throwingWin = {
    isDestroyed: () => false,
    getBounds: () => ({ x: 0, y: 0, width: 570, height: 780 }),
    getContentSize: () => [570, 780],
    isResizable: () => resizable,
    setResizable: (value) => {
      resizable = value;
    },
    setBounds: () => {
      throwCount += 1;
      if (throwCount >= 3) {
        throw new Error("boom");
      }
    },
    setContentSize: () => {},
  };

  assert.throws(
    () => applyFixedPanelBounds(throwingWin, { x: 100, y: 100, width: 380, height: 520 }),
    /boom/,
  );
  assert.equal(resizable, false);
});

test("WindowService enforces 380x520 across showPanel, moved, display-metrics-changed, and cleans up on dispose", () => {
  const screenEmitter = new EventEmitter();
  const display150 = {
    id: 1,
    bounds: { x: -1707, y: 0, width: 1707, height: 1067 },
    workArea: { x: -1707, y: 0, width: 1707, height: 1019 },
    scaleFactor: 1.5,
  };
  const display100 = {
    id: 2,
    bounds: { x: 0, y: 0, width: 2560, height: 1440 },
    workArea: { x: 0, y: 0, width: 2560, height: 1392 },
    scaleFactor: 1,
  };

  let cursorPoint = { x: 100, y: 100 };

  class MockBrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.bounds = { x: -1607, y: 100, width: opts.width, height: opts.height };
      this.contentSize = [opts.width, opts.height];
      this.resizable = opts.resizable;
      this.visible = false;
      this.destroyed = false;
      this.sent = [];
      this.simulateShowDrift = false;
      this.webContents = {
        send: (ch, payload) => this.sent.push({ ch, payload }),
      };
    }
    loadFile() {}
    loadURL() {}
    isDestroyed() {
      return this.destroyed;
    }
    isVisible() {
      return this.visible;
    }
    getBounds() {
      return { ...this.bounds };
    }
    getContentSize() {
      return [...this.contentSize];
    }
    isResizable() {
      return this.resizable;
    }
    setResizable(value) {
      this.resizable = value;
    }
    setBounds(next) {
      this.bounds = { ...next };
      this.contentSize = [next.width, next.height];
      // Simulate OS emitting moved synchronously during setBounds to verify re-entrancy guard
      this.emit("moved");
    }
    setContentSize(w, h) {
      this.contentSize = [w, h];
    }
    setAlwaysOnTop() {}
    show() {
      this.visible = true;
      if (this.simulateShowDrift) {
        // Simulate Windows WM_DPICHANGED inflating bounds right on show()
        this.bounds = { ...this.bounds, width: 570, height: 780 };
        this.contentSize = [570, 780];
        this.simulateShowDrift = false;
      }
    }
    focus() {}
    hide() {
      this.visible = false;
    }
    destroy() {
      this.destroyed = true;
    }
    getNativeWindowHandle() {
      return Buffer.alloc(8);
    }
  }

  screenEmitter.getCursorScreenPoint = () => cursorPoint;
  screenEmitter.getDisplayNearestPoint = (pt) => (pt.x < 0 ? display150 : display100);
  screenEmitter.getDisplayMatching = (rect) => (rect.x < 0 ? display150 : display100);

  const { WindowService, PANEL_WIDTH, PANEL_HEIGHT } = loadWindowService({
    electron: {
      BrowserWindow: MockBrowserWindow,
      screen: screenEmitter,
    },
  });

  const service = new WindowService("preload.js", "public", "renderer");
  const winInstance = service.createPanelWindow({ startHidden: true });
  assert.ok(winInstance);
  assert.equal(screenEmitter.listenerCount("display-metrics-changed"), 1);

  // 1. showPanel on 100% display even if show() triggers 570x780 DPI drift
  winInstance.simulateShowDrift = true;
  cursorPoint = { x: 200, y: 300 };
  service.showPanel();
  assert.deepEqual(winInstance.getBounds(), {
    x: 212,
    y: 312,
    width: PANEL_WIDTH,
    height: PANEL_HEIGHT,
  });
  assert.deepEqual(winInstance.getContentSize(), [PANEL_WIDTH, PANEL_HEIGHT]);

  // 2. Dragging across screens triggers `moved` with drifted size -> snapped back to 380x520
  winInstance.bounds = { x: -1500, y: 120, width: 253, height: 347 };
  winInstance.contentSize = [253, 347];
  winInstance.emit("moved");
  assert.deepEqual(winInstance.getBounds(), {
    x: -1500,
    y: 120,
    width: PANEL_WIDTH,
    height: PANEL_HEIGHT,
  });
  assert.deepEqual(winInstance.getContentSize(), [PANEL_WIDTH, PANEL_HEIGHT]);

  // 3. Display metrics change triggers resync
  winInstance.bounds = { x: 20, y: 20, width: 570, height: 780 };
  winInstance.contentSize = [570, 780];
  screenEmitter.emit("display-metrics-changed");
  assert.deepEqual(winInstance.getBounds(), {
    x: 20,
    y: 20,
    width: PANEL_WIDTH,
    height: PANEL_HEIGHT,
  });

  // 4. dispose cleans up screen listener
  service.dispose();
  assert.equal(screenEmitter.listenerCount("display-metrics-changed"), 0);
});
