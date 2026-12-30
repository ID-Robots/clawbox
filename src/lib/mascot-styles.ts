// Mascot keyframe animations. Pulled out of `Mascot.tsx` so the component
// file can focus on stateful React logic — these are static and never change
// at runtime.

export const MASCOT_KEYFRAMES = `
@keyframes mascot-waddle {
  0% { transform: translateY(0) rotate(0deg) scaleX(1); }
  10% { transform: translateY(-6px) rotate(-6deg) scaleX(0.95); }
  20% { transform: translateY(-2px) rotate(-3deg) scaleX(1); }
  30% { transform: translateY(-8px) rotate(0deg) scaleX(0.95); }
  40% { transform: translateY(-2px) rotate(3deg) scaleX(1); }
  50% { transform: translateY(-6px) rotate(6deg) scaleX(0.95); }
  60% { transform: translateY(-2px) rotate(3deg) scaleX(1); }
  70% { transform: translateY(-8px) rotate(0deg) scaleX(0.95); }
  80% { transform: translateY(-2px) rotate(-3deg) scaleX(1); }
  90% { transform: translateY(-6px) rotate(-6deg) scaleX(0.95); }
  100% { transform: translateY(0) rotate(0deg) scaleX(1); }
}
@keyframes mascot-thinking {
  0%, 100% { transform: translateY(0) rotate(0deg) scale(1); }
  20% { transform: translateY(-4px) rotate(-3deg) scale(1.02); }
  40% { transform: translateY(-2px) rotate(3deg) scale(1); }
  60% { transform: translateY(-6px) rotate(-2deg) scale(1.03); }
  80% { transform: translateY(-3px) rotate(2deg) scale(1.01); }
}
@keyframes mascot-frenzy {
  0% { transform: translateY(0) rotate(0deg) scale(1.05); }
  15% { transform: translateY(-8px) rotate(-8deg) scale(1.1); }
  30% { transform: translateY(-2px) rotate(5deg) scale(1.05); }
  45% { transform: translateY(-10px) rotate(-5deg) scale(1.1); }
  60% { transform: translateY(-2px) rotate(7deg) scale(1.05); }
  75% { transform: translateY(-8px) rotate(-7deg) scale(1.1); }
  100% { transform: translateY(0) rotate(0deg) scale(1.05); }
}
@keyframes money-rain {
  0% { transform: translateY(0) rotate(0deg) scale(1); opacity: 1; }
  30% { opacity: 1; }
  100% { transform: translateY(-350px) rotate(720deg) scale(0.5); opacity: 0; }
}
@keyframes frenzy-ring {
  0% { transform: translate(-50%, -50%) scale(0.3); opacity: 1; border-width: 4px; }
  100% { transform: translate(-50%, -50%) scale(4); opacity: 0; border-width: 1px; }
}
@keyframes damage-float {
  0% { transform: translateY(0) scale(0.5); opacity: 1; }
  20% { transform: translateY(-20px) scale(1.2); opacity: 1; }
  100% { transform: translateY(-80px) scale(0.8); opacity: 0; }
}
@keyframes speech-pop {
  0% { transform: scale(0); opacity: 0; }
  60% { transform: scale(1.08); }
  100% { transform: scale(1); opacity: 1; }
}
@keyframes think-dot {
  0%, 80%, 100% { transform: translateY(0); opacity: 0.4; }
  40% { transform: translateY(-8px); opacity: 1; }
}
`;
