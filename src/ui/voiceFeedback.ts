// 以 Decky AI 的底部语音浮层和五柱波形为参考。
export const voiceFeedbackStages = {
  listening: "在听",
  transcribing: "转写中",
  "no-speech": "没听清",
  "transcription-failed": "转写失败",
  "transcription-timeout": "转写超时",
  copied: "已复制到剪贴板",
} as const;

export const voiceFeedbackStyles = `
  @keyframes decky-vox-edge-enter {
    from { transform: scale(.28, .45); }
    to { transform: scale(1); }
  }
  html, body { background: transparent; margin: 0; }
  #decky-vox-voice {
    --accent: #a5d8fa;
    --bottom: max(16px, 3.5vh);
    position: fixed;
    inset: 0;
    z-index: 2147483050;
    pointer-events: none;
    overflow: hidden;
    color: #f3f6fd;
    font: 500 clamp(14px, 1.45vw, 18px)/1.4 system-ui, sans-serif;
    isolation: isolate;
  }
  #decky-vox-voice, #decky-vox-voice * { box-sizing: border-box; }
  #decky-vox-voice [hidden] { display: none; }

  #decky-vox-voice::before,
  #decky-vox-voice::after {
    --side: left;
    --direction: right;
    content: "";
    position: absolute;
    bottom: 0;
    width: min(40%, 440px);
    height: min(27%, 170px);
    background:
      linear-gradient(to var(--direction), var(--accent), transparent) var(--side) bottom / 100% 2px no-repeat,
      linear-gradient(to top, var(--accent), transparent) var(--side) bottom / 2px 100% no-repeat,
      radial-gradient(ellipse at var(--side) bottom, #7dbcf537, transparent 68%);
    opacity: 0;
    transform-origin: var(--side) bottom;
    transition: opacity 150ms ease-out;
  }
  #decky-vox-voice::before { left: 0; }
  #decky-vox-voice::after {
    --side: right;
    --direction: left;
    right: 0;
  }
  #decky-vox-voice[data-visible][data-phase="listening"]::before,
  #decky-vox-voice[data-visible][data-phase="listening"]::after {
    opacity: calc(.43 + .20 * var(--decky-vox-level));
    animation: decky-vox-edge-enter 200ms ease-out;
  }

  .decky-vox-card {
    position: absolute;
    bottom: var(--bottom);
    left: 50%;
    z-index: 1;
    width: max-content;
    max-width: calc(100vw - 32px);
    max-height: calc(100vh - 2 * var(--bottom));
    padding: 9px 12px;
    overflow: hidden;
    border: 1px solid #455b72;
    border-radius: 10px;
    background: #172331;
    box-shadow: 0 6px 20px #07121c66;
    overflow-wrap: anywhere;
    opacity: 0;
    visibility: hidden;
    transform: translate(-50%, 6px);
    transition: opacity 150ms ease-out, transform 165ms ease-out,
      visibility 0ms linear 165ms;
  }
  #decky-vox-voice[data-visible] .decky-vox-card {
    opacity: 1;
    visibility: visible;
    transform: translate(-50%, 0);
    transition-delay: 0ms;
  }
  .decky-vox-header {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .decky-vox-wave {
    display: flex;
    align-items: center;
    gap: 2px;
    flex: none;
    height: 16px;
    color: var(--accent);
  }
  #decky-vox-voice[data-phase="notice"] .decky-vox-wave { display: none; }
  .decky-vox-wave i {
    width: 2px;
    height: var(--bar);
    border-radius: 2px;
    background: currentColor;
    transform: scaleY(.34);
    transition: transform 85ms linear;
  }
  #decky-vox-voice[data-visible][data-phase="listening"] .decky-vox-wave i {
    transform: scaleY(calc(.42 + var(--decky-vox-level) * .74));
  }
  .decky-vox-step {
    font-weight: 650;
    white-space: nowrap;
  }

  @media (max-height: 380px) {
    #decky-vox-voice { --bottom: 12px; }
  }
  @media (prefers-reduced-motion: reduce) {
    #decky-vox-voice::before,
    #decky-vox-voice::after,
    #decky-vox-voice * {
      animation: none !important;
      transition-duration: 0ms !important;
      transition-delay: 0ms !important;
    }
    #decky-vox-voice[data-visible][data-phase="listening"]::before,
    #decky-vox-voice[data-visible][data-phase="listening"]::after { opacity: .53; }
    #decky-vox-voice[data-visible][data-phase="listening"] .decky-vox-wave i { transform: scaleY(.7); }
  }
`;

export const voiceFeedbackWave = `<div class="decky-vox-wave" aria-hidden="true">
  <i style="--bar:5px"></i>
  <i style="--bar:9px"></i>
  <i style="--bar:14px"></i>
  <i style="--bar:9px"></i>
  <i style="--bar:5px"></i>
</div>`;
