import React from 'react';

interface AudioBarsProps {
  level: number;
  voiceDetected?: boolean;
  light?: boolean;
}

export const AudioBars: React.FC<AudioBarsProps> = ({
  level,
  voiceDetected = false,
  light = false,
}) => {
  const clamped = voiceDetected
    ? Math.max(0.28, Math.min(1, level || 0.35))
    : Math.max(0.14, Math.min(0.32, (level || 0) * 0.45 + 0.14));
  const heights = [0.55, 1, 0.75, 0.9];

  return (
    <span className="inline-flex items-center gap-0.5 h-4" aria-hidden="true">
      {heights.map((mult, i) => (
        <span
          key={i}
          className={`w-0.5 rounded-full transition-transform duration-75 ${
            light
              ? voiceDetected
                ? 'bg-emerald-200'
                : 'bg-white/75'
              : voiceDetected
              ? 'bg-emerald-500'
              : 'bg-teal-500/60'
          }`}
          style={{
            height: '100%',
            transform: `scaleY(${Math.max(0.2, Math.min(1, clamped * mult))})`,
          }}
        />
      ))}
    </span>
  );
};
