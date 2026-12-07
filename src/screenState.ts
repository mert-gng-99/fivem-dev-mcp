// The size of the newest screenshot of each layer taken in this MCP process: nui_click and nui_state use it to convert image pixels.
// "game" is the 3D scene from screenshot-basic, "ui" is the NUI layer from the debugger.
import type { ImageSize } from './jpeg.js';

export type ScreenLayer = 'game' | 'ui';

export interface ScreenshotSize extends ImageSize {
  at: number;
  layer: ScreenLayer;
}

const sizes: Partial<Record<ScreenLayer, ScreenshotSize>> = {};
let newest: ScreenLayer | undefined;
/** True when the newest screenshot call returned a game image and a UI image of different pixel sizes. */
let mixed = false;

export function rememberScreenshotSize(size: ImageSize, layer: ScreenLayer = 'game', at = Date.now()): void {
  sizes[layer] = { width: size.width, height: size.height, at, layer };
  newest = layer;
  mixed = false;
}

/**
 * Marks that one screenshot call returned both layers. When their sizes differ, a pixel taken from one image means a
 * different place in the other, so callers that act on x,y must be told which image the agent read them from.
 */
export function rememberScreenshotPair(differ: boolean): void {
  mixed = differ;
}

/** True when the newest screenshot call returned two images of different sizes (see rememberScreenshotPair). */
export function screenshotSizesDiffer(): boolean {
  return mixed;
}

/** The size of the given layer's newest image, or of the newest image of any layer when none is named. */
export function lastScreenshotSize(layer?: ScreenLayer): ScreenshotSize | undefined {
  return sizes[layer ?? newest ?? 'game'];
}

/** Drops a layer's size when its newest image had no readable size, so an older size is not used for it. */
export function forgetScreenshotSize(layer: ScreenLayer): void {
  delete sizes[layer];
  if (newest === layer) newest = undefined;
  mixed = false;
}

export function clearScreenshotSize(): void {
  delete sizes.game;
  delete sizes.ui;
  newest = undefined;
  mixed = false;
}
