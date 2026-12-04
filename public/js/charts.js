'use strict';

// ── Likert visualisation + statistics (R6) ───────────────────────────────────
// Dependency-free horizontal bar charts built from plain DOM. Exposed as `Charts`.

window.Charts = (function () {
  /** Compute distribution + summary stats for one likert question. */
  function likertStats(question, responses) {
    const counts = new Array(question.labels.length).fill(0);
    let n = 0;
    for (const r of responses) {
      const v = r.answers ? r.answers[question.id] : undefined;
      if (Number.isInteger(v) && v >= 0 && v < counts.length) {
        counts[v] += 1;
        n += 1;
      }
    }
    let mean = null, median = null;
    if (n > 0) {
      let sum = 0;
      const values = [];
      counts.forEach((c, idx) => {
        sum += (idx + 1) * c;
        for (let k = 0; k < c; k++) values.push(idx + 1);
      });
      mean = sum / n;
      values.sort((a, b) => a - b);
      const mid = Math.floor(values.length / 2);
      median = values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
    }

    // Just-about-right metrics: for an odd-length scale the single middle index
    // is the optimum; report the share AT the optimum and the shares below/above
    // it. These replace the (meaningless) mean for JAR items.
    const optimumIndex = counts.length % 2 ? (counts.length - 1) / 2 : null;
    let optimumShare = null, belowShare = null, aboveShare = null;
    if (n > 0 && optimumIndex !== null) {
      let below = 0, at = 0, above = 0;
      counts.forEach((c, idx) => {
        if (idx < optimumIndex) below += c;
        else if (idx > optimumIndex) above += c;
        else at += c;
      });
      optimumShare = at / n; belowShare = below / n; aboveShare = above / n;
    }
    return { counts, n, mean, median, optimumIndex, optimumShare, belowShare, aboveShare };
  }

  function fmt(x) {
    return x === null ? '–' : (Math.round(x * 10) / 10).toFixed(1).replace('.', ',');
  }

  function pct(x, n) {
    return n > 0 && x !== null && x !== undefined ? Math.round(x * 100) + ' %' : '–';
  }

  /** Render a labelled bar chart for one likert question into `container`. */
  function renderLikert(container, question, responses) {
    const stats = likertStats(question, responses);
    const { counts, n, mean, median } = stats;
    const isJar = !!question.jar;
    const optIdx = stats.optimumIndex;
    const max = Math.max(1, ...counts);

    const chart = document.createElement('div');
    chart.className = 'chart';

    const title = document.createElement('div');
    title.className = 'qtitle';
    title.textContent = question.text;
    chart.appendChild(title);

    const stat = document.createElement('div');
    stat.className = 'stat';
    if (isJar && optIdx !== null) {
      const midLabel = question.labels[optIdx];
      stat.textContent =
        `n = ${n} · im Optimum „${midLabel}": ${pct(stats.optimumShare, n)}` +
        ` · darunter: ${pct(stats.belowShare, n)} · darüber: ${pct(stats.aboveShare, n)}` +
        ` · JAR-Skala (Mitte = optimal)`;
    } else {
      stat.textContent = `n = ${n} · Mittelwert ${fmt(mean)} · Median ${fmt(median)} (Skala 1–${question.labels.length})`;
    }
    chart.appendChild(stat);

    question.labels.forEach((label, idx) => {
      const c = counts[idx];
      const share = n > 0 ? Math.round((c / n) * 100) : 0;
      const isOpt = isJar && idx === optIdx;

      const row = document.createElement('div');
      row.className = 'bar-row' + (isOpt ? ' optimum' : '');

      const bl = document.createElement('div');
      bl.className = 'blabel';
      bl.textContent = isOpt ? `${idx + 1}. ${label} (optimal)` : `${idx + 1}. ${label}`;
      row.appendChild(bl);

      const track = document.createElement('div');
      track.className = 'bar-track';
      const fill = document.createElement('div');
      fill.className = 'bar-fill';
      fill.style.width = (c / max) * 100 + '%';
      track.appendChild(fill);
      row.appendChild(track);

      const bc = document.createElement('div');
      bc.className = 'bcount';
      bc.textContent = `${c} (${share}%)`;
      row.appendChild(bc);

      chart.appendChild(row);
    });

    container.appendChild(chart);
    return { n, mean, median, counts };
  }

  return { likertStats, renderLikert, fmt, pct };
})();
