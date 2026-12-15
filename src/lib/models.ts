export const CATALOG_REFRESH_HOURS = 8;
export const CATALOG_REFRESH_SECONDS = CATALOG_REFRESH_HOURS * 60 * 60;
export const CATALOG_REFRESH_MS = CATALOG_REFRESH_SECONDS * 1000;

export type SourceMode = "live" | "demo";

/** 能力支柱：与 Artificial Analysis Engineering Index 的子分数一一对应。 */
export type PillarKey = "coding" | "akw" | "science" | "reasoning" | "knowledge";

/** 视角：默认综合指数，其余为只关心编程/工程时使用的再组合。 */
export type ViewKey =
  | "intelligence"
  | "coding"
  | "codingEngineering"
  | "aaEngineering"
  | "custom";

export interface ModelViewDimensions {
  /** 每支支柱 0–100，直接来自 AA 官方子分数 */
  pillars: Record<PillarKey, number> | null;
  /** 每个支柱按评测权重平均的单次任务成本（美元），任一支柱缺少有效正价时整体留空。 */
  pillarCosts: Record<PillarKey, number> | null;
  openWeights: boolean | null;
}
export type SourceNoticeKey = "missingApiKey" | "apiError" | "unavailable";

export interface ModelPoint {
  id: string;
  slug: string;
  name: string;
  creator: string;
  creatorId: string | null;
  releaseDate: string | null;
  reasoning: boolean;
  intelligence: number | null;
  coding: number | null;
  agentic: number | null;
  costPerTask: number | null;
  inputPrice: number | null;
  outputPrice: number | null;
  blendedPrice: number | null;
  outputSpeed: number | null;
  latency: number | null;
  aaStale?: boolean;
  aaOpenWeights?: boolean;
  catalogIdentity?: { source: "aa-only" | "parallax"; aaId: string; parallaxId?: string };
  /** AA 提供完整支柱分数时，评测成本缺失仍可保留分数。 */
  dimensions?: ModelViewDimensions | null;
}

export interface ModelCatalog {
  models: ModelPoint[];
  syncedAt: string;
  refreshIntervalMs: number;
  indexVersion: number | null;
  source: {
    mode: SourceMode;
    provider: "Artificial Analysis";
    tier: string;
    url: string;
    notice?: string;
    noticeKey?: SourceNoticeKey;
    noticeStatus?: number;
  };
}

export function isChartableModel(
  model: ModelPoint,
): model is ModelPoint & { intelligence: number; costPerTask: number } {
  return (
    !model.aaStale &&
    typeof model.intelligence === "number" &&
    Number.isFinite(model.intelligence) &&
    typeof model.costPerTask === "number" &&
    Number.isFinite(model.costPerTask) &&
    model.costPerTask > 0
  );
}
