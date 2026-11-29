# Remotion React Composition Reference

> Open-source licensing note: Remotion requires a paid Company License for teams >3 employees. For fully MIT/open-source React pipelines with similar frame hooks, evaluate **Revideo**. For algorithmic diagrams, evaluate **Motion Canvas**.

## 1. Dual-Format (`16:9` + `9:16`) Nested Camera Rig Pattern
Isolate camera zoom/pan inside an inner `transformOrigin: '0 0'` wrapper while keeping the cursor and callout badges on an unscaled sibling overlay so zoom-ins never bloat HUD typography:

```tsx
import { AbsoluteFill, Composition, Sequence, interpolate, spring, useCurrentFrame, useVideoConfig } from 'remotion';

export const SaaSCameraDemo: React.FC<{ format: 'landscape' | 'portrait'; title: string }> = ({ format, title }) => {
  const frame = useCurrentFrame();
  const { fps, width, height } = useVideoConfig();
  const isPortrait = format === 'portrait';

  const zoom = interpolate(frame, [20, 55], [1, isPortrait ? 1.5 : 1.75], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const pop = spring({ frame: Math.max(0, frame - 35), fps, config: { damping: 15, stiffness: 220 } });
  const tx = interpolate(frame, [20, 55], [0, isPortrait ? -180 : -460], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const ty = interpolate(frame, [20, 55], [0, isPortrait ? -240 : -210], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });

  return (
    <AbsoluteFill style={{ backgroundColor: '#07111a', perspective: 1400 }}>
      <div style={{ position: 'absolute', inset: 0, transformOrigin: '0 0', transform: `translate3d(${tx}px, ${ty}px, 0) scale(${zoom})` }}>
        <Sequence from={0} durationInFrames={150}>
          <div style={{ width, height, display: 'grid', placeItems: 'center' }}>
            <button style={{ transform: `scale(${0.85 + 0.15 * pop})`, opacity: Math.min(1, pop) }}>{title}</button>
          </div>
        </Sequence>
      </div>
      {/* Unscaled HUD layer: cursor, callout pills, and safe-zone captions */}
      <div style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }} />
    </AbsoluteFill>
  );
};

export const Root = () => (
  <>
    <Composition id="Demo-16x9" component={SaaSCameraDemo} durationInFrames={180} fps={30} width={1920} height={1080} defaultProps={{ format: 'landscape', title: 'Run Router' }} />
    <Composition id="Demo-9x16" component={SaaSCameraDemo} durationInFrames={180} fps={30} width={1080} height={1920} defaultProps={{ format: 'portrait', title: 'Run Router' }} />
  </>
);
```

## 2. Studio Polish Packages & Component Registries
- **`@remotion/transitions`**: Use `<TransitionSeries>` with `slide()`, `fade()`, or zoom-blur match cuts between UI scenes without hard jump-cuts.
- **`@remotion/motion-blur` / `<HtmlInCanvasMotionBlur>`**: Eliminate strobing on fast whip-pans, 3D tilts, and camera push-ins with 180-degree shutter blending (`shutterAngle={180}`).
- **Component Registries (`remocn` / official `remotion-dev/skills`)**: Pull modular SaaS UI blocks (3D tilt showcase, command palettes, spring pop-out buttons) into React projects via `npx shadcn@latest add @remocn/<block>` instead of hand-coding boilerplate widgets.

## 3. CLI Verification & Rendering
- Single frame still check: `npx remotion still src/index.ts Demo-16x9 out/frame30.png --frame=30`
- Final MP4 render: `npx remotion render src/index.ts Demo-16x9 out/promo.mp4`
- Determinism rule: wrap any procedural noise/particles with `random('fixed-seed')` from `remotion` rather than `Math.random()`.
