import Plot2D from "./Plot2D";
import WolframPlot3D from "./WolframPlot3D";
import type { CasPlot } from "../lib/casRender";

/** CAS 结果中的图形（由 render:mathjs / 前端绘图管线产生）。 */
export default function CasPlotView({ plot }: { plot: CasPlot }) {
  if (plot.kind === "plot2d") {
    return (
      <div className="cas-plot cas-plot2d-wrap">
        <Plot2D
          expr={plot.expr}
          x={plot.x}
          fx={plot.fx}
          fy={plot.fy}
          t={plot.t}
          label={plot.label}
        />
      </div>
    );
  }
  return (
    <div className="cas-plot cas-plot3d-wrap">
      <WolframPlot3D expr={plot.expr} x={plot.x} y={plot.y} />
    </div>
  );
}
