// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAMapDetailProvider as createAMapProvider } from '../../src/browser/providers/amap';
import { normalizePostMap } from '../../src/domain/normalize';
import type { DetailMapModel } from '../../src/browser/providers/types';
import { hydrateDetail } from '../../src/browser/detail';
import { renderDetailMap } from '../../src/templates/detail';
import { resolveConfig } from '../../src/config/resolve';

const sdk = vi.hoisted(() => ({ load: vi.fn(), reset: vi.fn() }));
vi.mock('@amap/amap-jsapi-loader', () => ({ default: sdk }));
const config = {
  provider: 'amap' as const,
  amap: { key: 'key', mapStyle: 'amap://styles/dark', serviceHost: '/proxy' },
};
let instance: FakeMap;
let convertFrom: ReturnType<typeof vi.fn>;
let rejectedTrackStroke: string | undefined;
let onTrackPosition: (() => void) | undefined;
class FakeMap {
  listeners = new Map<string, () => void>();
  overlays: unknown[] = [];
  constructor(
    readonly container: HTMLElement,
    readonly options: Record<string, unknown>,
  ) {
    // Expose the externally constructed SDK instance to drive deterministic vendor events.
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    instance = this;
  }
  on(event: string, callback: () => void) {
    this.listeners.set(event, callback);
  }
  off(event: string) {
    this.listeners.delete(event);
  }
  emit(event: string) {
    this.listeners.get(event)?.();
  }
  add(overlays: unknown[]) {
    this.overlays.push(...overlays);
    overlays.forEach((overlay) => {
      if (overlay instanceof FakeMarker) this.container.append(overlay.options.content);
    });
  }
  remove = vi.fn((overlays: unknown[]) => {
    this.overlays = this.overlays.filter((overlay) => !overlays.includes(overlay));
  });
  setFitView = vi.fn();
  setStatus = vi.fn();
  destroy = vi.fn();
}
class FakeMarker {
  isTop = false;
  setTop = vi.fn((top: boolean) => {
    this.isTop = top;
  });
  setPosition = vi.fn(() => onTrackPosition?.());
  setMap = vi.fn();
  constructor(
    readonly options: {
      position: number[];
      content: HTMLElement;
      clickable?: boolean;
      bubble?: boolean;
    },
  ) {}
}
function markerButton(marker: FakeMarker): HTMLButtonElement {
  return marker.options.content!.querySelector<HTMLButtonElement>('.hpm-detail-marker')!;
}
class FakePolyline {
  setPath = vi.fn();
  setMap = vi.fn();
  hide = vi.fn();
  show = vi.fn();
  constructor(
    readonly options: {
      path: number[][];
      strokeColor?: string;
      strokeWeight?: number;
      strokeOpacity?: number;
    },
  ) {
    if (options.strokeColor === rejectedTrackStroke) throw new Error('overlay failed');
  }
}
function model(extra = {}): DetailMapModel {
  return {
    map: normalizePostMap(
      {
        points: [{ id: 'a', name: '<img onerror=alert(1)>', longitude: 121, latitude: 31 }],
        ...extra,
      },
      'test.md',
    )!,
    defaultZoom: 11,
  };
}
const recordedTrack = {
  version: 1 as const,
  coordinateSystem: 'wgs84' as const,
  segments: [
    [[110, 20] as const, [110.01, 20] as const],
    [[111, 21] as const, [111.01, 21] as const],
  ],
  stats: { distanceMeters: 2_000 },
};
function trackedModel(playback: boolean, onTrackError = vi.fn()): DetailMapModel {
  return {
    ...model({
      representative: 'a',
      points: [
        { id: 'a', name: 'A', longitude: 121, latitude: 31 },
        { id: 'b', name: 'B', longitude: 122, latitude: 32 },
      ],
      route: ['a', 'b'],
    }),
    track: recordedTrack,
    trackPlayback: playback,
    onTrackError,
  };
}
beforeEach(() => {
  rejectedTrackStroke = undefined;
  onTrackPosition = undefined;
  convertFrom = vi.fn(
    (
      batch: Array<readonly [number, number]>,
      _source: string,
      callback: (status: string, result?: { locations: unknown }) => void,
    ) => {
      callback('complete', {
        locations: batch.map(([longitude, latitude]) => [longitude + 0.1, latitude + 0.2]),
      });
    },
  );
  sdk.load.mockReset().mockResolvedValue({
    Map: FakeMap,
    Marker: FakeMarker,
    Polyline: FakePolyline,
    convertFrom,
  });
  sdk.reset.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('AMap adapter', () => {
  it.each([false, true])(
    'cleans up synchronous initial playback degradation (replacement=%s)',
    async (replacement) => {
      vi.stubGlobal('IntersectionObserver', undefined);
      const frames = new Map<number, FrameRequestCallback>();
      vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
        frames.set(1, callback);
        return 1;
      });
      vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
      const motionListeners = new Set<EventListener>();
      vi.stubGlobal('matchMedia', () => ({
        matches: false,
        addEventListener: (_type: string, callback: EventListener) => motionListeners.add(callback),
        removeEventListener: (_type: string, callback: EventListener) =>
          motionListeners.delete(callback),
      }));
      document.body.innerHTML = renderDetailMap({
        map: trackedModel(true).map,
        config: resolveConfig(
          {
            enabled: true,
            amap: { key: 'key', security: { service_host: 'https://example.com/proxy' } },
          },
          {},
        )!,
        track: {
          url: `/hexo-post-map/tracks/${'a'.repeat(64)}.json`,
          stats: recordedTrack.stats,
          playback: true,
        },
      });
      const root = document.querySelector<HTMLElement>('[data-hpm-detail]')!;
      const controls = root.querySelector<HTMLElement>('[data-hpm-playback]')!;
      const play = root.querySelector<HTMLButtonElement>('[data-hpm-play]')!;
      const range = root.querySelector<HTMLInputElement>('[data-hpm-progress]')!;
      const removedDocumentListener = vi.spyOn(document, 'removeEventListener');
      const status = root.querySelector<HTMLElement>('[data-hpm-status]')!;
      let replacementControls: HTMLElement | undefined;
      onTrackPosition = () => {
        // A synchronous SDK callback can reenter controls or a host navigation hook.
        play.click();
        if (replacement) {
          replacementControls = controls.cloneNode(true) as HTMLElement;
          replacementControls.hidden = false;
          controls.replaceWith(replacementControls);
          status.textContent = 'Replacement status';
        }
        throw new Error('initial SDK position update failed');
      };
      const provider = await createAMapProvider(config);
      const controller = hydrateDetail(
        root,
        async () => provider,
        async () =>
          new Response(JSON.stringify(recordedTrack), {
            headers: { 'content-type': 'application/json' },
          }),
      );
      try {
        for (let i = 0; i < 30; i++) await Promise.resolve();
        instance.emit('complete');
        for (let i = 0; i < 30; i++) await Promise.resolve();
        expect(motionListeners.size).toBe(0);
        expect(
          removedDocumentListener.mock.calls.some(([type]) => type === 'visibilitychange'),
        ).toBe(true);
        expect(frames.size).toBe(0);
        play.click();
        controls.querySelector<HTMLButtonElement>('[data-hpm-restart]')!.click();
        range.value = '0.5';
        range.dispatchEvent(new Event('input'));
        expect(range.getAttribute('aria-valuetext')).toBe('行程进度 0%');
        expect(frames.size).toBe(0);
        if (replacement) {
          expect(replacementControls?.hidden).toBe(false);
          expect(status.textContent).toBe('Replacement status');
        } else {
          expect(status.textContent).toBe('轨迹暂时无法加载，已显示地点路线。');
          expect(controls.hidden).toBe(true);
          expect(root.dataset.hpmActive).toBe('true');
          expect(
            instance.overlays.some(
              (overlay) => overlay instanceof FakePolyline && overlay.options.strokeWeight === 3,
            ),
          ).toBe(true);
        }
      } finally {
        controller.destroy();
        removedDocumentListener.mockRestore();
        document.body.innerHTML = '';
      }
    },
  );
  it('applies the configured style to a detail map', async () => {
    const provider = await createAMapProvider(config);
    const pending = provider.mountDetail(document.createElement('div'), model());

    expect(instance.options.mapStyle).toBe('amap://styles/dark');
    instance.emit('complete');
    (await pending).destroy();
  });

  it('preserves every visit and numbered marker in an out-and-back route', async () => {
    const provider = await createAMapProvider(config);
    const pending = provider.mountDetail(
      document.createElement('div'),
      model({
        representative: 'a',
        points: [
          { id: 'a', name: 'A', longitude: 121, latitude: 31 },
          { id: 'b', name: 'B', longitude: 122, latitude: 32 },
          { id: 'c', name: 'Independent', longitude: 123, latitude: 33 },
        ],
        route: ['a', 'b', 'a'],
      }),
    );
    const markers = instance.overlays.filter(
      (item): item is FakeMarker => item instanceof FakeMarker,
    );
    expect(
      markers.map((item) => [
        markerButton(item).querySelector('.hpm-detail-marker__label')?.textContent ?? '',
        item.options.position,
      ]),
    ).toEqual([
      ['1', [121, 31]],
      ['2', [122, 32]],
      ['3', [121, 31]],
      ['', [123, 33]],
    ]);
    expect(
      (instance.overlays.find((item) => item instanceof FakePolyline) as FakePolyline).options.path,
    ).toEqual([
      [121, 31],
      [122, 32],
      [121, 31],
    ]);
    instance.emit('complete');
    (await pending).destroy();
  });
  it('honors reduced motion for map animations', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const provider = await createAMapProvider(config);
    const pending = provider.mountDetail(document.createElement('div'), model());
    expect(instance.options.animateEnable).toBe(false);
    instance.emit('complete');
    (await pending).destroy();
  });
  it.each([{ serviceHost: '/proxy' }, { securityJsCode: 'code' }])(
    'sets only the selected security mode before loading API 2.0 (%j)',
    async (security) => {
      sdk.load.mockImplementation(async (options) => {
        expect((window as unknown as { _AMapSecurityConfig: unknown })._AMapSecurityConfig).toEqual(
          security,
        );
        expect(options).toEqual({ key: 'key', version: '2.0' });
        return {};
      });
      await createAMapProvider({
        provider: 'amap',
        amap: { key: 'key', mapStyle: 'amap://styles/normal', ...security },
      });
    },
  );

  it('resets the third-party failed loader so a later attempt can actually retry', async () => {
    sdk.load.mockRejectedValueOnce(new Error('network'));
    await expect(createAMapProvider(config)).rejects.toThrow('network');
    expect(sdk.reset).toHaveBeenCalledTimes(1);
    await expect(createAMapProvider(config)).resolves.toHaveProperty('mountDetail');
  });

  it.each([{ zoom: 14, expected: 14 }, { expected: 11 }])(
    'uses authored or default zoom for a single point (%j)',
    async ({ zoom, expected }) => {
      const provider = await createAMapProvider(config);
      const pending = provider.mountDetail(
        document.createElement('div'),
        model(zoom ? { zoom } : {}),
      );
      expect(instance.options).toMatchObject({
        center: [121, 31],
        zoom: expected,
        scrollWheel: false,
        touchZoom: false,
        dragEnable: false,
        keyboardEnable: false,
      });
      expect(instance.setFitView).not.toHaveBeenCalled();
      instance.emit('complete');
      const handle = await pending;
      handle.setInteractive(true);
      expect(instance.setStatus).toHaveBeenLastCalledWith(
        expect.objectContaining({ scrollWheel: true, touchZoom: true, dragEnable: true }),
      );
      handle.destroy();
      handle.destroy();
      expect(instance.destroy).toHaveBeenCalledTimes(1);
      expect(instance.listeners.size).toBe(0);
    },
  );

  it('fits every marker and follows route order without including independent points', async () => {
    const provider = await createAMapProvider(config);
    const data = model({
      representative: 'b',
      points: [
        { id: 'a', name: 'A', longitude: 121, latitude: 31 },
        { id: 'b', name: 'B', longitude: 122, latitude: 32 },
        { id: 'c', name: 'C', longitude: 123, latitude: 33 },
      ],
      route: ['b', 'a'],
    });
    const pending = provider.mountDetail(document.createElement('div'), data);
    const markers = instance.overlays.filter(
      (overlay): overlay is FakeMarker => overlay instanceof FakeMarker,
    );
    expect(markers.map((marker) => marker.options.position)).toEqual([
      [122, 32],
      [121, 31],
      [123, 33],
    ]);
    expect(markers.map((marker) => marker.options.content.tagName)).toEqual(['DIV', 'DIV', 'DIV']);
    expect(markers.map((marker) => markerButton(marker).tagName)).toEqual([
      'BUTTON',
      'BUTTON',
      'BUTTON',
    ]);
    expect(markers.map((marker) => markerButton(marker).getAttribute('aria-label'))).toEqual([
      '显示地点 1：B',
      '显示地点 2：A',
      '显示地点：C',
    ]);
    expect(
      markers.every((marker) => markerButton(marker).getAttribute('aria-expanded') === 'false'),
    ).toBe(true);
    expect(markers.every((marker) => markerButton(marker).querySelector('a') === null)).toBe(true);
    expect(
      markers.map(
        (marker) =>
          markerButton(marker).querySelector('.hpm-detail-marker__label')?.textContent ?? '',
      ),
    ).toEqual(['1', '2', '']);
    expect(
      markers.map((marker) => ({
        viewBox: markerButton(marker).querySelector('svg')?.getAttribute('viewBox'),
        shape: markerButton(marker).querySelectorAll('.hpm-detail-marker__shape').length,
        dot: markerButton(marker).querySelectorAll('.hpm-detail-marker__dot').length,
      })),
    ).toEqual([
      { viewBox: '0 0 30 38', shape: 1, dot: 0 },
      { viewBox: '0 0 30 38', shape: 1, dot: 0 },
      { viewBox: '0 0 30 38', shape: 1, dot: 1 },
    ]);
    const line = instance.overlays.find(
      (overlay) => overlay instanceof FakePolyline,
    ) as FakePolyline;
    expect(line.options.path).toEqual([
      [122, 32],
      [121, 31],
    ]);
    expect(line.options).toMatchObject({ strokeColor: '#0f766e', strokeWeight: 3 });
    instance.emit('complete');
    const handle = await pending;
    expect(instance.setFitView).toHaveBeenCalledWith(markers, true, [112, 24, 24, 24]);
    handle.destroy();
  });

  it('shows only one custom place tooltip and closes it through every supported interaction', async () => {
    const provider = await createAMapProvider(config);
    const container = document.createElement('div');
    document.body.append(container);
    const pending = provider.mountDetail(
      container,
      model({
        representative: 'a',
        points: [
          { id: 'a', name: 'First place', longitude: 121, latitude: 31 },
          { id: 'b', name: 'Second place', longitude: 122, latitude: 32 },
        ],
        route: ['a', 'b'],
      }),
    );
    const markers = instance.overlays.filter(
      (overlay): overlay is FakeMarker => overlay instanceof FakeMarker,
    );
    const [first, second] = markers.map(markerButton);
    const firstTooltip =
      markers[0]!.options.content.querySelector<HTMLElement>('[role="tooltip"]')!;
    const secondTooltip =
      markers[1]!.options.content.querySelector<HTMLElement>('[role="tooltip"]')!;

    expect(first!.tagName).toBe('BUTTON');
    expect(first!.className).toContain('hpm-detail-marker');
    expect(first!.getAttribute('aria-expanded')).toBe('false');
    first!.click();
    expect(markers[0]!.isTop).toBe(true);
    expect(markers[1]!.isTop).toBe(false);
    expect(first!.getAttribute('aria-expanded')).toBe('true');
    expect(first!.getAttribute('aria-describedby')).toBe(firstTooltip.id);
    expect(firstTooltip.hidden).toBe(false);

    second!.click();
    expect(markers[0]!.isTop).toBe(false);
    expect(markers[1]!.isTop).toBe(true);
    expect(first!.getAttribute('aria-expanded')).toBe('false');
    expect(first!.hasAttribute('aria-describedby')).toBe(false);
    expect(firstTooltip.hidden).toBe(true);
    expect(second!.getAttribute('aria-expanded')).toBe('true');
    expect(secondTooltip.hidden).toBe(false);

    second!.click();
    expect(markers[1]!.isTop).toBe(false);
    expect(second!.getAttribute('aria-expanded')).toBe('false');
    first!.click();
    instance.emit('click');
    expect(first!.getAttribute('aria-expanded')).toBe('false');
    expect(markers[0]!.isTop).toBe(false);

    first!.click();
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    expect(first!.getAttribute('aria-expanded')).toBe('false');
    expect(markers[0]!.isTop).toBe(false);
    first!.click();
    instance.emit('zoomstart');
    expect(first!.getAttribute('aria-expanded')).toBe('false');
    expect(markers[0]!.isTop).toBe(false);
    second!.click();
    expect(second!.getAttribute('aria-expanded')).toBe('true');

    const secondScroller = secondTooltip.querySelector<HTMLElement>('.hpm-detail-tooltip__scroll')!;
    Object.defineProperties(secondScroller, {
      clientHeight: { configurable: true, value: 100 },
      scrollHeight: { configurable: true, value: 320 },
    });
    secondScroller.scrollTop = 0;
    container.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    expect(secondScroller.scrollTop).toBe(220);
    expect(secondTooltip.scrollTop).toBe(0);
    expect(second!.getAttribute('aria-expanded')).toBe('true');
    secondTooltip.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    secondTooltip.click();
    expect(second!.getAttribute('aria-expanded')).toBe('true');

    second!.focus();
    container.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(second!.getAttribute('aria-expanded')).toBe('false');
    expect(markers[1]!.isTop).toBe(false);
    expect(document.activeElement).toBe(second);

    instance.emit('complete');
    const handle = await pending;
    handle.setInteractive(true);
    expect(instance.setStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({ keyboardEnable: true, dragEnable: true }),
    );
    handle.destroy();
    expect(markers.every((marker) => marker.isTop === false)).toBe(true);
    first!.click();
    expect(first!.getAttribute('aria-expanded')).toBe('false');
    expect(instance.listeners.size).toBe(0);
    container.remove();
  });

  it('raises the active marker across mouse and keyboard-style clicks at identical coordinates', async () => {
    const provider = await createAMapProvider(config);
    const container = document.createElement('div');
    const pending = provider.mountDetail(
      container,
      model({
        representative: 'a',
        points: [
          { id: 'a', name: 'First visit', longitude: 121, latitude: 31 },
          { id: 'b', name: 'Second visit', longitude: 121, latitude: 31 },
        ],
        route: ['a', 'b'],
      }),
    );
    const markers = instance.overlays.filter(
      (overlay): overlay is FakeMarker => overlay instanceof FakeMarker,
    );
    const first = markerButton(markers[0]!);
    const second = markerButton(markers[1]!);

    first.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    expect(markers.map((marker) => marker.isTop)).toEqual([true, false]);

    second.focus();
    second.click();
    expect(markers.map((marker) => marker.isTop)).toEqual([false, true]);

    instance.emit('complete');
    const handle = await pending;
    handle.destroy();
    expect(markers.map((marker) => marker.isTop)).toEqual([false, false]);
  });

  it('removes tooltip listeners when initialization fails', async () => {
    const provider = await createAMapProvider(config);
    const container = document.createElement('div');
    const pending = provider.mountDetail(
      container,
      model({
        representative: 'a',
        points: [
          { id: 'a', name: 'A', longitude: 121, latitude: 31 },
          { id: 'b', name: 'B', longitude: 122, latitude: 32 },
        ],
      }),
    );
    const marker = instance.overlays[0] as FakeMarker;
    const pin = markerButton(marker);
    expect(pin.className).toBe('hpm-detail-marker');
    expect(pin.getAttribute('aria-expanded')).toBe('false');
    pin.click();
    expect(marker.isTop).toBe(true);
    instance.setFitView.mockImplementationOnce(() => {
      throw new Error('Unable to fit map');
    });
    instance.emit('complete');
    await expect(pending).rejects.toThrow();
    pin.click();
    expect(pin.getAttribute('aria-expanded')).toBe('false');
    expect(marker.isTop).toBe(false);
    expect(instance.listeners.size).toBe(0);
  });

  it('uses the container route color for route strokes', async () => {
    const provider = await createAMapProvider(config);
    const container = document.createElement('div');
    container.style.setProperty('--hpm-route-color', '#a855f7');
    document.body.append(container);
    const pending = provider.mountDetail(
      container,
      model({
        representative: 'a',
        points: [
          { id: 'a', name: 'A', longitude: 121, latitude: 31 },
          { id: 'b', name: 'B', longitude: 122, latitude: 32 },
        ],
        route: ['b', 'a'],
      }),
    );
    const line = instance.overlays.find(
      (overlay) => overlay instanceof FakePolyline,
    ) as FakePolyline;
    expect(line.options).toMatchObject({ strokeColor: '#a855f7', strokeWeight: 3 });
    instance.emit('complete');
    (await pending).destroy();
    container.remove();
  });

  it('replaces the schematic route with fitted recorded-track overlays and updates them in place', async () => {
    const provider = await createAMapProvider(config);
    const container = document.createElement('div');
    container.style.setProperty('--hpm-track-color', '#64748b');
    container.style.setProperty('--hpm-track-progress-color', '#f97316');
    document.body.append(container);
    const pending = provider.mountDetail(container, trackedModel(true));
    await vi.waitFor(() => expect(convertFrom).toHaveBeenCalledTimes(1));
    const markers = instance.overlays.filter(
      (overlay): overlay is FakeMarker => overlay instanceof FakeMarker,
    );
    const placeMarkers = markers.filter((marker) =>
      marker.options.content?.querySelector('button'),
    );
    const movingMarker = markers.find((marker) =>
      marker.options.content?.classList.contains('hpm-track-marker'),
    );
    const lines = instance.overlays.filter(
      (overlay): overlay is FakePolyline => overlay instanceof FakePolyline,
    );
    const fullLines = lines.filter((line) => line.options.strokeColor === '#64748b');
    const progressLines = lines.filter((line) => line.options.strokeColor === '#f97316');

    expect(placeMarkers).toHaveLength(2);
    expect(placeMarkers.map((marker) => markerButton(marker).textContent?.trim())).toEqual([
      '1',
      '2',
    ]);
    expect(placeMarkers.map((marker) => markerButton(marker).getAttribute('aria-label'))).toEqual([
      '显示地点 1：A',
      '显示地点 2：B',
    ]);
    expect(fullLines).toHaveLength(2);
    expect(progressLines).toHaveLength(2);
    expect(progressLines.map((line) => line.options.path)).toEqual([
      [
        [110.1, 20.2],
        [110.11, 20.2],
      ],
      [
        [111.1, 21.2],
        [111.11, 21.2],
      ],
    ]);
    expect(progressLines.every((line) => line.hide.mock.calls.length === 1)).toBe(true);
    expect(
      lines.some((line) =>
        line.options.path.some(([longitude]) => longitude === 121 || longitude === 122),
      ),
    ).toBe(false);
    expect(movingMarker?.options).toMatchObject({ clickable: false, bubble: false });
    expect(movingMarker?.options.position).toEqual([110.1, 20.2]);

    instance.emit('complete');
    const handle = await pending;
    expect(handle.hasTrack).toBe(true);
    expect(handle.setTrackProgress).toBeTypeOf('function');
    expect(instance.setFitView).toHaveBeenCalledWith(
      [...placeMarkers, ...fullLines],
      true,
      [112, 24, 24, 24],
    );
    handle.setTrackProgress?.(0.75);
    expect(progressLines.every((line) => line.setPath.mock.calls.length > 0)).toBe(true);
    expect(progressLines.every((line) => line.show.mock.calls.length > 0)).toBe(true);
    expect(movingMarker?.setPosition).toHaveBeenCalledTimes(1);
    expect(instance.destroy).not.toHaveBeenCalled();
    handle.destroy();
    expect(
      [...fullLines, ...progressLines].every((line) => line.setMap.mock.calls[0]?.[0] === null),
    ).toBe(true);
    expect(movingMarker?.setMap).toHaveBeenCalledWith(null);
    container.remove();
  });

  it('renders display-only tracks without progress overlays or a moving marker', async () => {
    const provider = await createAMapProvider(config);
    const container = document.createElement('div');
    container.style.setProperty('--hpm-track-color', '#64748b');
    container.style.setProperty('--hpm-track-progress-color', '#f97316');
    const pending = provider.mountDetail(container, trackedModel(false));
    await vi.waitFor(() => expect(convertFrom).toHaveBeenCalledTimes(1));
    instance.emit('complete');
    const handle = await pending;
    const lines = instance.overlays.filter(
      (overlay): overlay is FakePolyline => overlay instanceof FakePolyline,
    );
    const markers = instance.overlays.filter(
      (overlay): overlay is FakeMarker => overlay instanceof FakeMarker,
    );

    expect(lines).toHaveLength(2);
    expect(lines.every((line) => line.options.strokeColor === '#64748b')).toBe(true);
    expect(
      markers.some((marker) => marker.options.content?.classList.contains('hpm-track-marker')),
    ).toBe(false);
    expect(handle.hasTrack).toBe(true);
    expect(handle.setTrackProgress).toBeUndefined();
    handle.destroy();
  });

  it('degrades conversion failure once to the schematic route without WGS84 overlays', async () => {
    convertFrom.mockImplementation((_batch, _source, callback) => callback('error'));
    const provider = await createAMapProvider(config);
    const onTrackError = vi.fn();
    const pending = provider.mountDetail(
      document.createElement('div'),
      trackedModel(true, onTrackError),
    );
    await vi.waitFor(() => expect(onTrackError).toHaveBeenCalledTimes(1));
    instance.emit('complete');
    const handle = await pending;
    const lines = instance.overlays.filter(
      (overlay): overlay is FakePolyline => overlay instanceof FakePolyline,
    );

    expect(lines).toHaveLength(1);
    expect(lines[0]?.options.path).toEqual([
      [121, 31],
      [122, 32],
    ]);
    expect(handle.hasTrack).not.toBe(true);
    expect(handle.setTrackProgress).toBeUndefined();
    handle.destroy();
  });

  it('degrades a sparse conversion result once to the schematic route', async () => {
    convertFrom.mockImplementation((batch, _source, callback) => {
      const locations = new Array<unknown>(batch.length);
      locations[0] = [110.1, 20.2];
      callback('complete', { locations });
    });
    const provider = await createAMapProvider(config);
    const onTrackError = vi.fn();
    const pending = provider.mountDetail(
      document.createElement('div'),
      trackedModel(true, onTrackError),
    );

    await vi.waitFor(() => expect(onTrackError).toHaveBeenCalledTimes(1));
    instance.emit('complete');
    const handle = await pending;
    const lines = instance.overlays.filter(
      (overlay): overlay is FakePolyline => overlay instanceof FakePolyline,
    );

    expect(onTrackError).toHaveBeenCalledTimes(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.options.path).toEqual([
      [121, 31],
      [122, 32],
    ]);
    expect(
      lines.some((line) => line.options.path.some((coordinate) => coordinate === undefined)),
    ).toBe(false);
    expect(handle.hasTrack).not.toBe(true);
    expect(handle.setTrackProgress).toBeUndefined();
    handle.destroy();
  });

  it('degrades track-overlay construction failure without failing the provider', async () => {
    rejectedTrackStroke = '#64748b';
    const provider = await createAMapProvider(config);
    const onTrackError = vi.fn();
    const container = document.createElement('div');
    container.style.setProperty('--hpm-track-color', '#64748b');
    const pending = provider.mountDetail(container, trackedModel(true, onTrackError));
    await vi.waitFor(() => expect(onTrackError).toHaveBeenCalledTimes(1));
    instance.emit('complete');
    const handle = await pending;
    const lines = instance.overlays.filter(
      (overlay): overlay is FakePolyline => overlay instanceof FakePolyline,
    );

    expect(lines).toHaveLength(1);
    expect(lines[0]?.options.path).toEqual([
      [121, 31],
      [122, 32],
    ]);
    expect(handle.hasTrack).not.toBe(true);
    handle.destroy();
  });

  it('uses the single mount deadline to degrade a stalled conversion after map readiness', async () => {
    vi.useFakeTimers();
    convertFrom.mockImplementation(() => {});
    const provider = await createAMapProvider(config);
    const onTrackError = vi.fn();
    const pending = provider.mountDetail(
      document.createElement('div'),
      trackedModel(true, onTrackError),
    );
    instance.emit('complete');
    const resolved = expect(pending).resolves.toMatchObject({ hasTrack: false });

    await vi.advanceTimersByTimeAsync(20_000);

    await resolved;
    expect(onTrackError).toHaveBeenCalledTimes(1);
    expect(instance.destroy).not.toHaveBeenCalled();
  });

  it('aborts a pending conversion and ignores its late vendor callback', async () => {
    let late: ((status: string, result?: { readonly locations?: unknown }) => void) | undefined;
    convertFrom.mockImplementation((_batch, _source, callback) => {
      late = callback;
    });
    const provider = await createAMapProvider(config);
    const abort = new AbortController();
    const onTrackError = vi.fn();
    const pending = provider.mountDetail(document.createElement('div'), {
      ...trackedModel(true, onTrackError),
      signal: abort.signal,
    });

    abort.abort();
    await expect(pending).rejects.toThrow('cancelled');
    const overlaysBeforeLateCallback = [...instance.overlays];
    late?.('complete', { locations: recordedTrack.segments[0] });
    await Promise.resolve();
    expect(instance.overlays).toEqual(overlaysBeforeLateCallback);
    expect(instance.destroy).toHaveBeenCalledTimes(1);
    expect(onTrackError).not.toHaveBeenCalled();
  });

  it('destroys a pending map on abort and rejects initialization', async () => {
    const provider = await createAMapProvider(config);
    const abort = new AbortController();
    const pending = provider.mountDetail(document.createElement('div'), {
      ...model(),
      signal: abort.signal,
    });
    const marker = instance.overlays[0] as FakeMarker;
    markerButton(marker).click();
    expect(marker.isTop).toBe(true);
    abort.abort();
    await expect(pending).rejects.toThrow();
    expect(marker.isTop).toBe(false);
    expect(instance.destroy).toHaveBeenCalledTimes(1);
  });

  it.each(['before', 'after'])(
    'keeps the detail map interactive when a generic SDK error occurs %s readiness',
    async (phase) => {
      vi.stubGlobal('IntersectionObserver', undefined);
      document.body.innerHTML = renderDetailMap({
        map: model().map,
        config: resolveConfig(
          { enabled: true, amap: { key: 'key', security: { security_js_code: 'test' } } },
          {},
        )!,
      });
      const root = document.querySelector<HTMLElement>('[data-hpm-detail]')!;
      const canvas = root.querySelector<HTMLElement>('[data-hpm-canvas]')!;
      const provider = await createAMapProvider(config);
      const controller = hydrateDetail(root, async () => provider);
      try {
        await vi.waitFor(() => expect(instance.container).toBe(canvas));
        if (phase === 'before') instance.emit('error');
        instance.emit('complete');
        await vi.waitFor(() => expect(root.dataset.hpmActive).toMatch(/^(true|false)$/u));
        if (phase === 'after') instance.emit('error');
        const pin = canvas.querySelector<HTMLButtonElement>('.hpm-detail-marker')!;
        pin.click();
        expect(root.dataset.hpmActive).toBe('true');
        expect(root.querySelector('[data-hpm-status]')?.textContent).toBe('');
        expect(root.querySelector<HTMLElement>('[data-hpm-fallback]')?.hidden).toBe(true);
        expect(pin.getAttribute('aria-expanded')).toBe('true');
      } finally {
        controller.destroy();
        document.body.innerHTML = '';
      }
    },
  );

  it('times out initialization when the API never emits complete', async () => {
    vi.useFakeTimers();
    const provider = await createAMapProvider(config);
    const pending = provider.mountDetail(document.createElement('div'), model());
    const rejected = expect(pending).rejects.toThrow();
    instance.emit('error');
    expect(instance.destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20_000);
    await rejected;
    expect(instance.destroy).toHaveBeenCalledTimes(1);
  });
});
