import { BrowserWindow, screen } from "electron";
import path from "node:path";
import { registerWindowIpcHandlers } from "./window-ipc";
import { isAppQuitting } from "./app-quit-state";
import {
  captureForegroundWindow,
  readNativeHandle,
  restoreForegroundWindow,
  type ForegroundWindowHandle,
} from "../utils/foreground-window";

export { setAppIsQuitting } from "./app-quit-state";

export const PANEL_WIDTH = 380;
export const PANEL_HEIGHT = 520;

export type PanelPoint = { x: number; y: number };
export type PanelRect = { x: number; y: number; width: number; height: number };
export type PanelSize = { width: number; height: number };

export type BoundsAdjustableWindow = Pick<
  BrowserWindow,
  | "getBounds"
  | "getContentSize"
  | "setBounds"
  | "setContentSize"
  | "isResizable"
  | "setResizable"
  | "isDestroyed"
>;

/** 打开后短时间内忽略 blur，避免快捷键松键或点托盘瞬间的焦点抖动误关浮窗 */
const BLUR_GRACE_MS = 180;

export type PanelShownPayload = {
  view: "list" | "settings";
};

/** 计算光标附近的浮窗目标区域，并将其夹紧在当前显示器工作区内 */
export function calculatePanelBounds(
  cursor: PanelPoint,
  workArea: PanelRect,
  size: PanelSize = { width: PANEL_WIDTH, height: PANEL_HEIGHT },
): PanelRect {
  let x = cursor.x + 12;
  let y = cursor.y + 12;

  if (x + size.width > workArea.x + workArea.width) {
    x = cursor.x - size.width - 12;
  }
  if (y + size.height > workArea.y + workArea.height) {
    y = cursor.y - size.height - 12;
  }

  return clampPanelBoundsToWorkArea({ x, y, width: size.width, height: size.height }, workArea);
}

/** 将给定尺寸的浮窗矩形夹紧在显示器工作区内 */
export function clampPanelBoundsToWorkArea(bounds: PanelRect, workArea: PanelRect): PanelRect {
  const maxX = Math.max(workArea.x, workArea.x + workArea.width - bounds.width);
  const maxY = Math.max(workArea.y, workArea.y + workArea.height - bounds.height);
  const x = Math.max(workArea.x, Math.min(bounds.x, maxX));
  const y = Math.max(workArea.y, Math.min(bounds.y, maxY));

  return {
    x: Math.round(x),
    y: Math.round(y),
    width: bounds.width,
    height: bounds.height,
  };
}

function hasPanelSizeDrifted(win: BoundsAdjustableWindow, target: PanelSize): boolean {
  const bounds = win.getBounds();
  const [contentWidth, contentHeight] = win.getContentSize();
  // 150%/125% 等分数缩放下，偶数逻辑宽高的外框偶有 1 DIP 舍入，而 contentSize 仍精确等于目标值
  return (
    contentWidth !== target.width ||
    contentHeight !== target.height ||
    Math.abs(bounds.width - target.width) > 1 ||
    Math.abs(bounds.height - target.height) > 1
  );
}

function needsSecondBoundsPass(win: BoundsAdjustableWindow, target: PanelRect): boolean {
  const bounds = win.getBounds();
  return (
    hasPanelSizeDrifted(win, target) ||
    bounds.x !== target.x ||
    bounds.y !== target.y
  );
}

/**
 * 跨异 DPI 显示器移动固定尺寸浮窗时，同时重置位置与逻辑尺寸：
 * - 第一次 setBounds 先将窗体切到目标显示器，使系统更新其关联 DPI；
 * - 若尺寸或位置因源/目标屏 DPI 差异发生偏移，再在同一显示器上下文补一次 setBounds；
 * - 若固定不可缩放标记拦截了尺寸修正，则临时放开 resizable 后恢复原状。
 */
export function applyFixedPanelBounds(
  win: BoundsAdjustableWindow,
  targetBounds: PanelRect,
): void {
  if (win.isDestroyed()) return;

  win.setBounds(targetBounds);
  if (needsSecondBoundsPass(win, targetBounds)) {
    win.setBounds(targetBounds);
  }

  if (!hasPanelSizeDrifted(win, targetBounds)) return;

  const wasResizable = win.isResizable();
  if (!wasResizable) {
    win.setResizable(true);
  }
  try {
    win.setBounds(targetBounds);
    win.setContentSize(targetBounds.width, targetBounds.height);
    if (needsSecondBoundsPass(win, targetBounds)) {
      win.setBounds(targetBounds);
    }
  } finally {
    if (!wasResizable && !win.isDestroyed()) {
      win.setResizable(false);
    }
  }
}

/**
 * 单浮窗管理服务
 * - 唯一常驻隐藏浮窗（focusable: true），支持呼出即搜与内嵌设置
 * - 呼出前记录原前台窗口句柄，粘贴隐藏时归还焦点
 * - 失焦自动隐藏，支持在录制快捷键/弹窗时临时抑制
 */
export class WindowService {
  private panelWin: BrowserWindow | null = null;
  private previousForegroundHwnd: ForegroundWindowHandle | null = null;
  private shownAt = 0;
  private suppressBlurHide = false;
  private isAdjustingBounds = false;
  private ipcRegistered = false;
  private displayMetricsListening = false;
  private onPanelHidden: (() => void) | null = null;
  private readonly handleDisplayMetricsChanged = () => {
    this.syncPanelSize();
  };

  constructor(
    private readonly preloadPath: string,
    private readonly publicPath: string,
    private readonly rendererPath: string,
    private readonly devServerUrl?: string,
  ) {}

  private loadRenderer(win: BrowserWindow): void {
    if (this.devServerUrl) {
      win.loadURL(this.devServerUrl);
    } else {
      win.loadFile(path.join(this.rendererPath, "index.html"));
    }
  }

  private getSelfHandle(): ForegroundWindowHandle | null {
    if (!this.panelWin || this.panelWin.isDestroyed()) return null;
    try {
      return readNativeHandle(this.panelWin.getNativeWindowHandle());
    } catch {
      return null;
    }
  }

  private applyPanelBounds(targetBounds: PanelRect): void {
    if (!this.panelWin || this.panelWin.isDestroyed()) return;
    this.isAdjustingBounds = true;
    try {
      applyFixedPanelBounds(this.panelWin, targetBounds);
    } finally {
      this.isAdjustingBounds = false;
    }
  }

  /** 校验并在需要时把浮窗修正回固定逻辑宽高（防止跨屏拖拽、显示缩放变化或隐藏态显示后尺寸漂移） */
  private syncPanelSize(explicitBounds?: PanelRect): void {
    if (!this.panelWin || this.panelWin.isDestroyed() || this.isAdjustingBounds) return;

    const current = this.panelWin.getBounds();
    const target =
      explicitBounds ??
      clampPanelBoundsToWorkArea(
        { x: current.x, y: current.y, width: PANEL_WIDTH, height: PANEL_HEIGHT },
        screen.getDisplayMatching(current).workArea,
      );

    const sizeDrifted = hasPanelSizeDrifted(this.panelWin, target);
    const posDrifted = !!explicitBounds && (current.x !== target.x || current.y !== target.y);
    if (!sizeDrifted && !posDrifted) return;

    this.applyPanelBounds(target);
  }

  /** 将浮窗定位在光标附近，并夹紧在当前显示器工作区内，同时重置为固定逻辑宽高 */
  private positionNearCursor(): PanelRect | null {
    if (!this.panelWin || this.panelWin.isDestroyed()) return null;

    const cursor = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursor);
    const targetBounds = calculatePanelBounds(cursor, display.workArea);
    this.applyPanelBounds(targetBounds);
    return targetBounds;
  }

  /** 创建唯一常驻浮窗（不透明窗体，保留系统原生阴影、Win11 圆角与 ClearType 字体） */
  public createPanelWindow(options?: {
    startHidden?: boolean;
    theme?: "light" | "dark";
  }): BrowserWindow {
    const startHidden = !!options?.startHidden;
    const backgroundColor = options?.theme === "dark" ? "#191715" : "#faf7f2";

    this.panelWin = new BrowserWindow({
      width: PANEL_WIDTH,
      height: PANEL_HEIGHT,
      frame: false,
      backgroundColor,
      hasShadow: true,
      roundedCorners: true,
      focusable: true,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      icon: path.join(this.publicPath, "icon.png"),
      webPreferences: {
        preload: this.preloadPath,
      },
    });

    if (!this.ipcRegistered) {
      registerWindowIpcHandlers({
        hidePanel: () => this.hidePanel(),
        setBlurHideSuppressed: (suppressed) => this.setBlurHideSuppressed(suppressed),
      });
      this.ipcRegistered = true;
    }

    this.loadRenderer(this.panelWin);

    this.panelWin.once("ready-to-show", () => {
      if (!startHidden) {
        this.showPanel();
      }
    });

    this.panelWin.on("blur", () => {
      if (this.suppressBlurHide) return;
      if (Date.now() - this.shownAt < BLUR_GRACE_MS) return;
      this.hidePanel();
    });

    this.panelWin.on("moved", () => {
      this.syncPanelSize();
    });

    if (!this.displayMetricsListening) {
      screen.on("display-metrics-changed", this.handleDisplayMetricsChanged);
      this.displayMetricsListening = true;
    }

    // 关闭操作仅隐藏，应用退出统一由托盘/设置退出按钮触发
    this.panelWin.on("close", (event) => {
      if (!isAppQuitting()) {
        event.preventDefault();
        this.hidePanel();
      }
    });

    return this.panelWin;
  }

  public getPanelWindow(): BrowserWindow | null {
    return this.panelWin;
  }

  public setBlurHideSuppressed(suppressed: boolean): void {
    this.suppressBlurHide = !!suppressed;
  }

  public setOnPanelHidden(listener: (() => void) | null): void {
    this.onPanelHidden = listener;
  }

  public showPanel(options?: { preserveState?: boolean; view?: "list" | "settings" }): void {
    if (!this.panelWin || this.panelWin.isDestroyed()) {
      this.createPanelWindow({ startHidden: true });
    }
    if (!this.panelWin || this.panelWin.isDestroyed()) return;

    const preserveState = !!options?.preserveState;
    const view = options?.view ?? "list";

    if (!this.panelWin.isVisible()) {
      const captured = captureForegroundWindow(this.getSelfHandle());
      if (captured !== null) {
        this.previousForegroundHwnd = captured;
      }
    }

    let targetBounds: PanelRect | undefined;
    if (!preserveState) {
      targetBounds = this.positionNearCursor() ?? undefined;
    } else {
      this.syncPanelSize();
    }

    this.suppressBlurHide = false;
    this.panelWin.setAlwaysOnTop(true, "pop-up-menu");
    this.shownAt = Date.now();
    this.panelWin.show();
    // Windows 隐藏态跨 DPI 显示瞬间可能再次触发尺寸漂移，show 后复核一次
    this.syncPanelSize(targetBounds);
    this.panelWin.focus();

    if (!preserveState || options?.view) {
      const payload: PanelShownPayload = { view };
      this.panelWin.webContents.send("panel-shown", payload);
    }
  }

  public showSettings(): void {
    this.showPanel({ view: "settings" });
  }

  public restorePanel(): void {
    this.showPanel({ preserveState: true });
  }

  public hidePanel(): void {
    this.suppressBlurHide = false;
    if (this.panelWin && !this.panelWin.isDestroyed() && this.panelWin.isVisible()) {
      this.panelWin.hide();
    }
    this.onPanelHidden?.();
  }

  /** 隐藏浮窗并将前台焦点交还给呼出前的目标窗口，供自动模拟粘贴使用 */
  public hideAndRestoreFocus(): ForegroundWindowHandle | null {
    const target = this.previousForegroundHwnd;
    if (target) {
      // 在浮窗仍处于前台时优先归还焦点，避免先 hide 导致 Windows 前台焦点锁拦截
      restoreForegroundWindow(target);
    }
    this.hidePanel();
    if (target) {
      restoreForegroundWindow(target);
    }
    return target;
  }

  public togglePanel(): void {
    if (!this.panelWin || this.panelWin.isDestroyed()) {
      this.createPanelWindow({ startHidden: true });
    }
    if (this.panelWin?.isVisible()) {
      this.hidePanel();
    } else {
      this.showPanel();
    }
  }

  public dispose(): void {
    this.previousForegroundHwnd = null;
    this.onPanelHidden = null;
    if (this.displayMetricsListening) {
      screen.removeListener("display-metrics-changed", this.handleDisplayMetricsChanged);
      this.displayMetricsListening = false;
    }
    if (this.panelWin && !this.panelWin.isDestroyed()) {
      this.panelWin.removeAllListeners("close");
      this.panelWin.removeAllListeners("blur");
      this.panelWin.removeAllListeners("moved");
      this.panelWin.destroy();
    }
    this.panelWin = null;
  }
}
