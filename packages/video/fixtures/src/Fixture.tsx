import { AbsoluteFill, interpolate, useCurrentFrame } from 'remotion';

export const Fixture = () => {
  const frame = useCurrentFrame();
  const enter = interpolate(frame, [0, 20], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const scale = interpolate(frame, [0, 59], [0.92, 1.04], {
    extrapolateRight: 'clamp',
  });
  const barX = interpolate(frame, [0, 59], [-220, 1280], {
    extrapolateRight: 'clamp',
  });

  return (
    <AbsoluteFill
      style={{
        backgroundColor: '#0B1220',
        color: '#F8FAFC',
        fontFamily: 'sans-serif',
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <div
        style={{
          fontSize: 120,
          fontWeight: 800,
          letterSpacing: -4,
          opacity: enter,
          transform: `scale(${scale})`,
        }}
      >
        DSH VIDEO
      </div>
      <div style={{ fontSize: 40, marginTop: 12, color: '#7DD3FC', opacity: enter }}>
        P5 runner fixture · 2s
      </div>
      <div
        style={{
          position: 'absolute',
          left: 0,
          top: 560,
          width: 220,
          height: 10,
          backgroundColor: '#F472B6',
          transform: `translateX(${barX}px)`,
        }}
      />
    </AbsoluteFill>
  );
};
