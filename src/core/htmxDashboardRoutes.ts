import { Elysia } from "elysia";
import type { StoredVoiceTraceEvent, VoiceTraceEventStore } from "./trace";
import type {
  StoredVoiceCallReviewArtifact,
  VoiceCallReviewArtifact,
  VoiceCallReviewStore,
} from "../testing/review";
import type { LiveCallViewer } from "../client/liveCallViewer";
import {
  renderVoiceCostDashboardFromEvents,
  renderVoiceLiveCallViewerFromViewer,
  renderVoiceReplayTimelineFromArtifact,
  resolveVoiceDashboardRenderers,
  type VoiceDashboardHTMXAttributes,
  type VoiceDashboardHTMXRendererConfig,
} from "../client/htmxDashboardRenderers";
import type { VoiceCostDashboardOptions } from "../client/costDashboard";

const HTML_HEADERS = { "content-type": "text/html; charset=utf-8" };

type VoiceHTMXDashboardRoutesShared = {
  name?: string;
  render?: VoiceDashboardHTMXRendererConfig;
};

export type VoiceHTMXCostDashboardRoutesOptions =
  VoiceHTMXDashboardRoutesShared & {
    bucketBy?: VoiceCostDashboardOptions["bucketBy"];
    currency?: string;
    fromMs?: () => number | undefined;
    path?: string;
    pollIntervalMs?: number;
    resolveEvents: () =>
      | Promise<ReadonlyArray<StoredVoiceTraceEvent>>
      | ReadonlyArray<StoredVoiceTraceEvent>;
    title?: string;
    toMs?: () => number | undefined;
  };

export type VoiceHTMXReplayTimelineRoutesOptions =
  VoiceHTMXDashboardRoutesShared & {
    /** The HTML route mounts at `${path}/:artifactId`. */
    path?: string;
    resolveArtifact: (
      artifactId: string,
    ) =>
      | Promise<StoredVoiceCallReviewArtifact | undefined>
      | StoredVoiceCallReviewArtifact
      | undefined;
    title?: string;
  };

export type VoiceHTMXLiveCallViewerRoutesOptions =
  VoiceHTMXDashboardRoutesShared & {
    /** Route mounts at `${path}/:sessionId`. */
    path?: string;
    pollIntervalMs?: number;
    resolveViewer: (
      sessionId: string,
    ) => Promise<LiveCallViewer | undefined> | LiveCallViewer | undefined;
    title?: string;
  };

export type VoiceHTMXDashboardRoutesOptions = {
  cost?: Omit<
    VoiceHTMXCostDashboardRoutesOptions,
    keyof VoiceHTMXDashboardRoutesShared
  >;
  liveCall?: Omit<
    VoiceHTMXLiveCallViewerRoutesOptions,
    keyof VoiceHTMXDashboardRoutesShared
  >;
  name?: string;
  render?: VoiceDashboardHTMXRendererConfig;
  replay?: Omit<
    VoiceHTMXReplayTimelineRoutesOptions,
    keyof VoiceHTMXDashboardRoutesShared
  >;
};

// Convenience: wire trace + review stores directly.
export type CreateVoiceHTMXDashboardRoutesFromStoresOptions = {
  liveViewerByCallId?: (
    sessionId: string,
  ) => Promise<LiveCallViewer | undefined> | LiveCallViewer | undefined;
  pollIntervalMs?: number;
  render?: VoiceDashboardHTMXRendererConfig;
  reviewStore?: VoiceCallReviewStore;
  traceStore?: VoiceTraceEventStore;
};
