import katex from "katex";

import { ModelExplorer } from "@/components/model-explorer";
import type { RecentModelUpdateData } from "@/components/recent-model-updates";
import catalog from "@/data/catalog.json";
import updates from "@/data/recent-model-updates.json";
import type { ModelCatalog } from "@/lib/models";

const KNEE_COST_FORMULA = String.raw`
x = \frac{\log_{10}(C) - \log_{10}(C_0)}{\log_{10}(C_1) - \log_{10}(C_0)}`;
// 速度轴横轴换成输出速度 X，下标 0 是最快端，归一化后 x 越大代表越慢
const KNEE_SPEED_FORMULA = String.raw`
x = \frac{\log_{10}(X_0) - \log_{10}(X)}{\log_{10}(X_0) - \log_{10}(X_1)}`;
const KNEE_INTELLIGENCE_FORMULA = String.raw`
y = \frac{I - I_0}{I_1 - I_0}`;
const KNEE_SCORE_FORMULA = String.raw`\mathrm{kneeScore} = y - x`;
const KNEE_DISTANCE_FORMULA = String.raw`\mathrm{idealDistance} = \sqrt{x^2 + (1-y)^2}`;

function renderKneeFormula(expression: string) {
  const markup = katex.renderToString(expression, {
    displayMode: false,
    throwOnError: false,
  });

  return (
    <span
      className="recommendations__formula-display"
      dangerouslySetInnerHTML={{ __html: markup }}
    />
  );
}

export default function Home() {
  // 每个模型在新增和变更两组各显示最新一条，完整历史留在数据文件里。
  const seen = new Set<string>();
  const events = (updates as RecentModelUpdateData).events
    .toSorted((a, b) => b.observedAt.localeCompare(a.observedAt))
    .filter(({ kind, modelId }) => {
      const key = kind + ":" + modelId;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

  return (
    <ModelExplorer
      initialCatalog={catalog as ModelCatalog}
      events={events}
      kneeFormulas={{
        cost: renderKneeFormula(KNEE_COST_FORMULA),
        speed: renderKneeFormula(KNEE_SPEED_FORMULA),
        intelligence: renderKneeFormula(KNEE_INTELLIGENCE_FORMULA),
        score: renderKneeFormula(KNEE_SCORE_FORMULA),
        distance: renderKneeFormula(KNEE_DISTANCE_FORMULA),
      }}
    />
  );
}
