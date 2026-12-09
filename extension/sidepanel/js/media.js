/**
 * External-window capture via getDisplayMedia.
 *
 * The user explicitly picks a window (PDF viewer, Word, PowerPoint, another
 * browser, ...) from the side panel. We keep the stream alive only while the
 * "Watch window" toggle is on, and grab a single JPEG frame per question.
 */
export class DisplayCapture {
  constructor(video, { onEnded } = {}) {
    this.video = video;
    this.onEnded = onEnded;
    this.stream = null;
    this.label = "";
    this.surface = "";

    this.handleTrackEnded = () => {
      const label = this.label;
      this.stop();
      this.onEnded?.(label);
    };
  }

  get active() {
    return Boolean(
      this.stream && this.stream.getVideoTracks().some((track) => track.readyState === "live"),
    );
  }

  get supported() {
    return Boolean(navigator.mediaDevices?.getDisplayMedia);
  }

  async start() {
    if (!this.supported) {
      throw new Error("Window capture is not available in this browser.");
    }
    if (this.active) {
      return { label: this.label, surface: this.surface };
    }

    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          frameRate: { ideal: 8, max: 15 },
          width: { max: 1920 },
          height: { max: 1080 },
        },
        audio: false,
        preferCurrentTab: false,
        selfBrowserSurface: "exclude",
        surfaceSwitching: "include",
      });
    } catch (error) {
      throw new Error(displayCaptureErrorMessage(error));
    }

    const track = stream.getVideoTracks()[0];
    if (!track) {
      stream.getTracks().forEach((item) => item.stop());
      throw new Error("The selected window did not provide a video track.");
    }

    this.stream = stream;
    this.label = track.label || "Shared window";
    this.surface = track.getSettings?.().displaySurface || "window";
    track.addEventListener("ended", this.handleTrackEnded);

    this.video.srcObject = stream;
    this.video.muted = true;
    try {
      await this.video.play();
    } catch {
      /* Chrome may reject play() while the video is offscreen; frames still arrive */
    }

    await this.waitForFrame(5000);
    return { label: this.label, surface: this.surface };
  }

  async waitForFrame(timeoutMs = 5000) {
    if (this.video.videoWidth > 0 && this.video.readyState >= 2) return;

    await new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        this.video.removeEventListener("loadedmetadata", check);
        this.video.removeEventListener("playing", check);
      };
      const finish = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const check = () => {
        if (this.video.videoWidth > 0) finish();
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("The shared window did not produce a frame in time."));
      }, timeoutMs);

      this.video.addEventListener("loadedmetadata", check);
      this.video.addEventListener("playing", check);
      check();
    });
  }

  async grabFrame() {
    if (!this.active) throw new Error("No window is being watched.");
    await this.waitForFrame(1800);

    const width = this.video.videoWidth;
    const height = this.video.videoHeight;
    if (!width || !height) throw new Error("The shared window has no frame yet.");

    const maxWidth = 1440;
    const maxHeight = 1200;
    const scale = Math.min(1, maxWidth / width, maxHeight / height);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));

    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not prepare the frame for capture.");
    context.drawImage(this.video, 0, 0, canvas.width, canvas.height);

    return {
      dataUrl: canvas.toDataURL("image/jpeg", 0.72),
      width: canvas.width,
      height: canvas.height,
      label: this.label,
      surface: this.surface,
    };
  }

  stop() {
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.removeEventListener("ended", this.handleTrackEnded);
        try {
          track.stop();
        } catch {
          /* ignore */
        }
      }
    }
    this.stream = null;
    this.video.srcObject = null;
    this.label = "";
    this.surface = "";
  }
}

export function displayCaptureErrorMessage(error) {
  const name = error?.name || "";
  if (name === "NotAllowedError" || name === "AbortError") {
    return "Window sharing was cancelled.";
  }
  if (name === "NotSupportedError") {
    return "This browser cannot share a window from the side panel. Use Snapshot for the current tab instead.";
  }
  if (name === "InvalidStateError") {
    return "The window picker is already open. Finish or cancel it, then try again.";
  }
  return error instanceof Error ? error.message : String(error);
}
