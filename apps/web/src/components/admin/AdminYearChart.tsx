import type { CSSProperties } from 'react';
import { SITE_LABELS, SITES, type YearComparison } from '@/lib/admin/analytics';

/** 棒の中に本数を書く、いちばん高い棒に対する割合の下限。これより低いと文字が収まらない */
const MIN_LABEL_RATIO = 0.1;

interface AdminYearChartProps {
  comparison: Pick<YearComparison, 'year' | 'years' | 'totals'>;
  /** 選べる年。ここに無い年（記事の無い年）の棒は押せない */
  selectableYears: number[];
  onYear: (year: number) => void;
}

// 年ごとの本数の積み上げ棒グラフ（左が古い年）。棒を押すとその年を選ぶ
export function AdminYearChart({ comparison, selectableYears, onYear }: AdminYearChartProps) {
  const { year, years, totals } = comparison;
  const columns = years.map((y, i) => {
    const counts = SITES.map((site) => ({ site, count: totals[site][i] ?? 0 }));
    return { y, counts, sum: counts.reduce((n, { count }) => n + count, 0) };
  });
  const max = Math.max(1, ...columns.map(({ sum }) => sum));

  return (
    <div className="admin-year-chart">
      <ul className="admin-year-chart-legend">
        {SITES.map((site) => (
          <li key={site} data-site={site}>
            {SITE_LABELS[site]}
          </li>
        ))}
      </ul>
      <div className="admin-year-chart-plot" role="group" aria-label="年ごとの本数のグラフ">
        {columns.map(({ y, counts, sum }) => (
          <button
            key={y}
            type="button"
            className="admin-year-chart-column"
            aria-pressed={y === year}
            aria-label={`${y}年 合計 ${sum}、${counts
              .map(({ site, count }) => `${SITE_LABELS[site]} ${count}`)
              .join('、')}`}
            disabled={!selectableYears.includes(y)}
            onClick={() => onYear(y)}
          >
            <span className="admin-year-chart-stack">
              <span className="admin-year-chart-sum">{sum}</span>
              {/* 上から積むので逆順にする（下から shuntaka.dev、Zenn、DevelopersIO、Speaker Deck） */}
              {counts
                .filter(({ count }) => count > 0)
                .reverse()
                .map(({ site, count }) => (
                  <span
                    key={site}
                    className="admin-year-chart-segment"
                    data-site={site}
                    style={{ '--ratio': count / max } as CSSProperties}
                  >
                    {count / max >= MIN_LABEL_RATIO && count}
                  </span>
                ))}
            </span>
            <span className="admin-year-chart-year">{y}</span>
            <span className="admin-year-chart-tooltip">
              {counts.toReversed().map(({ site, count }) => (
                <span key={site} data-site={site}>
                  <strong>{count}</strong> {SITE_LABELS[site]}
                </span>
              ))}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
