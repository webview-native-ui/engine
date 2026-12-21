import type { WebProjectionScope } from './projection/scope.js';

/** All wire coordinates are CSS pixels, relative to the Web viewport. */
export interface Frame {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface ScrollPlacement {
  id: string;
  reuse?: boolean;
  offsetX: number;
  offsetY: number;
  viewport: Frame;
  clip: Frame;
  contentWidth: number;
  contentHeight: number;
  frame: Frame;
}
/** A source and its native rendering. Kind/placement are opaque layout identity keys. */
export interface WebProjectionSource {
  element: HTMLElement;
  /** Exact DOM sources represented by this control. Replaces the default [element] when supplied. */
  sources?: HTMLElement[];
  scrollElement?: HTMLElement;
  control: Frame & { id: string; kind?: string; placement?: string; dark?: boolean; rtl?: boolean; scroll?: ScrollPlacement };
}
/** Multiple fixed fallback elements sharing one Native capture/cover/restore transaction. */
export interface ScopedWebProjectionSource extends WebProjectionSource {
  scope: WebProjectionScope;
}
export interface PreparedWebProjection {
  token: string;
  /** Native guarantees that these immutable image files were reused without changing their pixels. */
  reused?: boolean;
  timing?: { waitMs: number; acquisitionMs: number; processingMs: number };
  /** anchorBounds locates the renderer’s layout anchor within the image crop, in viewport units. */
  parts: (Frame & {
    ids: string[];
    url: string;
    /** This immutable file was reused even if other parts changed. */
    reused?: boolean;
    anchorBounds?: Frame;
  })[];
}
/** Each action carries only the fields required by that phase of handoff. */
export type WebProjectionRequest =
  | {
      action: 'prepare';
      revision: number;
      viewportWidth: number;
      ids: string[];
      captureMode?: 'view';
      imageSurface?: 'web';
      captureID?: string;
      captureOwner?: string;
      captureDelayMs?: number;
      /** Native-view contact stops momentum before measuring and acquiring pixels.
       * iOS also defers idle acquisition while scrolling. Defaults to false.
       */
      stopScrollBeforeCapture?: boolean;
    }
  | {
      action: 'cover';
      token: string;
      transient?: boolean;
      viewportWidth?: number;
      parts?: (Frame & { ids: string[] })[];
    }
  | { action: 'restore'; token: string; viewportWidth: number; parts: (Frame & { ids: string[] })[] }
  | { action: 'prepared' | 'painted' | 'restored' | 'release'; token: string }
  | { action: 'decoded'; token: string }
  | { action: 'reset' }
  | {
      action: 'change';
      captureOwner?: string;
      /** Visual changes retire old pixels while keeping live, unacquired geometry available for contact. */
      retainPending?: boolean;
    };
/** Empty prepare results mean capture is unavailable; a partial capture is never valid. */
export type WebProjectionResult<Request extends WebProjectionRequest> = Request extends { action: 'prepare' }
  ? PreparedWebProjection | { token?: never; parts?: never }
  : Request extends { action: 'cover' | 'restore' }
    ? { shown: boolean }
    : Request extends { action: 'decoded' }
      ? { acquisitionToReadyMs?: number; contactToReadyMs?: number }
      : Request extends { action: 'painted' }
        ? { shown: boolean } | void
        : void;
export interface ListenerHandle {
  remove(): Promise<void> | void;
}
/** Implement with the owning plugin's existing ordered transport. No engine plugin registration. */
export interface WebProjectionInteraction {
  active: boolean;
  /** Advertised only by a native window with a pre-dispatch hook. */
  capturePolicy?: 'preinteraction';
  /** Native can arm a request during a gesture, while deferring idle acquisition until release. */
  prepareDuringInteraction?: boolean;
  /** Immutable pixels selected before this contact changes the screen. */
  captureID?: string;
  captureOwner?: string;
  captureState?: 'waiting' | 'processing';
  mainThreadMs?: number;
}
export interface WebProjectionTransport {
  send<Request extends WebProjectionRequest>(request: Request): Promise<WebProjectionResult<Request>>;
  listen(listener: (event: WebProjectionInteraction) => void): Promise<ListenerHandle>;
}
