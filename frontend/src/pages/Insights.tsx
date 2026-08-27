import { useState, useEffect, useCallback } from 'react';
import {
  Brain, Zap, Target, RefreshCw, TrendingUp, Clock,
  GitBranch, AlertTriangle, Lightbulb, Activity, Users2
} from 'lucide-react';
import {
  Chart as ChartJS, ArcElement, CategoryScale, LinearScale,
  BarElement, LineElement, PointElement, Title, Tooltip, Legend, Filler
} from 'chart.js';
import { Doughnut, Bar, Line } from 'react-chartjs-2';
import { useTheme } from '../contexts/ThemeContext';
import GradientText from '../components/GradientText';
import { API_URL } from '../config';

ChartJS.register(
  ArcElement, CategoryScale, LinearScale, BarElement,
  LineElement, PointElement, Title, Tooltip, Legend, Filler
);

// ─── Types ────────────────────────────────────────────────────────────────────

interface CategoryEntry  { category: string; hours: number; percentage: number; }
interface PhaseEntry     { phase: string; count: number; percentage: number; }
interface FocusPoint     { date: string; focusScore: number; }
interface PeakWindow     { startHour: number; endHour: number; totalLines: number; label: string; }
interface CategoryTrend  { date: string; label: string; dsa: number; project: number; debugging: number; learning: number; }

interface MLData {
  categoryBreakdown: CategoryEntry[];
  phaseDistribution: PhaseEntry[];
  productivityScore: number;
  consistencyScore: number;
  focusTrend: FocusPoint[];
  contextSwitching: { switchCount: number };
  peakWindow: PeakWindow;
  insights: string[];
  categoryTrend: CategoryTrend[];
  totalActivities: number;
}

// ─── Constants ────────────────────────────────────────────────────────────────

const CATEGORY_META: Record<string, { label: string; color: string; emoji: string }> = {
  dsa:       { label: 'DSA / Problem Solving', color: '#6366f1', emoji: '🧩' },
  project:   { label: 'Project Development',   color: '#10b981', emoji: '🏗️' },
  debugging: { label: 'Debugging',             color: '#f59e0b', emoji: '🐛' },
  learning:  { label: 'Learning',              color: '#3b82f6', emoji: '📚' },
};

const PHASE_META: Record<string, { label: string; color: string }> = {
  thinking:    { label: 'Thinking',    color: '#8b5cf6' },
  coding:      { label: 'Coding',      color: '#10b981' },
  debugging:   { label: 'Debugging',   color: '#f59e0b' },
  distraction: { label: 'Distraction', color: '#ef4444' },
};

// ─── Sub-components ──────────────────────────────────────────────────────────

function ScoreGauge({ label, score, color, icon }: { label: string; score: number; color: string; icon: React.ReactNode }) {
  const { theme } = useTheme();
  const clamped = Math.max(0, Math.min(100, score));
  const circumference = 2 * Math.PI * 38;
  const offset = circumference - (clamped / 100) * circumference;

  return (
    <div
      className="rounded-2xl p-5 flex flex-col items-center gap-3"
      style={{ backgroundColor: `${theme.colors.surface}cc`, border: `1px solid ${theme.colors.border}` }}
    >
      <div className="relative w-24 h-24">
        <svg className="w-full h-full -rotate-90" viewBox="0 0 88 88">
          <circle cx="44" cy="44" r="38" fill="none" stroke={`${theme.colors.border}55`} strokeWidth="8" />
          <circle
            cx="44" cy="44" r="38" fill="none" stroke={color} strokeWidth="8"
            strokeDasharray={circumference} strokeDashoffset={offset}
            strokeLinecap="round"
            style={{ transition: 'stroke-dashoffset 1s ease' }}
          />
        </svg>
        <div className="absolute inset-0 flex items-center justify-center">
          <span className="text-2xl font-bold" style={{ color }}>{clamped}</span>
        </div>
      </div>
      <div className="flex items-center gap-2" style={{ color: theme.colors.textSecondary }}>
        {icon}
        <span className="text-sm font-medium">{label}</span>
      </div>
    </div>
  );
}

function InsightCard({ text, idx }: { text: string; idx: number }) {
  const { theme } = useTheme();
  const colors = ['#6366f1', '#10b981', '#f59e0b', '#3b82f6', '#ec4899'];
  const color = colors[idx % colors.length];

  return (
    <div
      className="rounded-xl p-4 text-sm leading-relaxed"
      style={{
        backgroundColor: `${color}15`,
        borderLeft: `3px solid ${color}`,
        color: theme.colors.text
      }}
    >
      {text}
    </div>
  );
}

function StatCard({ label, value, sub, icon, color }: {
  label: string; value: string | number; sub?: string; icon: React.ReactNode; color: string;
}) {
  const { theme } = useTheme();
  return (
    <div
      className="rounded-2xl p-5 flex items-start gap-4"
      style={{ backgroundColor: `${theme.colors.surface}cc`, border: `1px solid ${theme.colors.border}` }}
    >
      <div className="rounded-xl p-3" style={{ backgroundColor: `${color}20` }}>
        <span style={{ color }}>{icon}</span>
      </div>
      <div>
        <p className="text-xs font-medium uppercase tracking-wider" style={{ color: theme.colors.textSecondary }}>{label}</p>
        <p className="text-2xl font-bold mt-1" style={{ color: theme.colors.text }}>{value}</p>
        {sub && <p className="text-xs mt-0.5" style={{ color: theme.colors.textSecondary }}>{sub}</p>}
      </div>
    </div>
  );
}

// ─── Empty State ──────────────────────────────────────────────────────────────

function EmptyState({ theme }: { theme: any }) {
  return (
    <div className="flex flex-col items-center justify-center py-24 gap-5">
      <div className="text-6xl">🧠</div>
      <h2 className="text-2xl font-bold" style={{ color: theme.colors.text }}>No Insights Yet</h2>
      <p className="text-center max-w-sm" style={{ color: theme.colors.textSecondary }}>
        Install the VS Code extension and start coding. AI insights appear after your first tracked session.
      </p>
    </div>
  );
}

// ─── Main Page ────────────────────────────────────────────────────────────────

export default function Insights({ user }: { user: any }) {
  const { theme } = useTheme();
  const [data, setData] = useState<MLData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchInsights = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`${API_URL}/api/ml/${user.id}`, { credentials: 'include' });
      if (res.ok) {
        setData(await res.json());
      } else {
        setError('Failed to load insights');
      }
    } catch (e) {
      setError('Network error — is the backend running?');
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => { fetchInsights(); }, [fetchInsights]);

  // ── Chart helpers ──────────────────────────────────────────────────────────

  const categoryDonutData = data ? {
    labels: data.categoryBreakdown.map(c => CATEGORY_META[c.category]?.label ?? c.category),
    datasets: [{
      data: data.categoryBreakdown.map(c => c.hours),
      backgroundColor: data.categoryBreakdown.map(c => CATEGORY_META[c.category]?.color ?? '#888'),
      borderWidth: 0,
      hoverOffset: 6
    }]
  } : null;

  const phaseDonutData = data ? {
    labels: data.phaseDistribution.map(p => PHASE_META[p.phase]?.label ?? p.phase),
    datasets: [{
      data: data.phaseDistribution.map(p => p.count),
      backgroundColor: data.phaseDistribution.map(p => PHASE_META[p.phase]?.color ?? '#888'),
      borderWidth: 0,
      hoverOffset: 6
    }]
  } : null;

  const focusTrendData = data ? {
    labels: data.focusTrend.map(f => {
      const d = new Date(f.date);
      return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
    }),
    datasets: [{
      label: 'Focus Score',
      data: data.focusTrend.map(f => f.focusScore),
      borderColor: '#6366f1',
      backgroundColor: 'rgba(99,102,241,0.15)',
      tension: 0.4,
      fill: true,
      pointBackgroundColor: '#6366f1',
      pointRadius: 5
    }]
  } : null;

  const categoryTrendData = data ? {
    labels: data.categoryTrend.map(d => d.label),
    datasets: [
      { label: '🧩 DSA',       data: data.categoryTrend.map(d => d.dsa),       backgroundColor: '#6366f1cc', stack: 'stack' },
      { label: '🏗️ Project',   data: data.categoryTrend.map(d => d.project),   backgroundColor: '#10b981cc', stack: 'stack' },
      { label: '🐛 Debugging', data: data.categoryTrend.map(d => d.debugging), backgroundColor: '#f59e0bcc', stack: 'stack' },
      { label: '📚 Learning',  data: data.categoryTrend.map(d => d.learning),  backgroundColor: '#3b82f6cc', stack: 'stack' },
    ]
  } : null;

  const chartOptions: any = {
    responsive: true,
    maintainAspectRatio: false,
    plugins: {
      legend: { labels: { color: theme.colors.textSecondary, font: { size: 12 } } },
      tooltip: { backgroundColor: theme.colors.surface, titleColor: theme.colors.text, bodyColor: theme.colors.textSecondary }
    },
    scales: {
      x: { ticks: { color: theme.colors.textSecondary }, grid: { color: `${theme.colors.border}44` } },
      y: { ticks: { color: theme.colors.textSecondary }, grid: { color: `${theme.colors.border}44` } }
    }
  };

  const donutOptions: any = {
    responsive: true,
    maintainAspectRatio: false,
    cutout: '68%',
    plugins: {
      legend: { position: 'bottom', labels: { color: theme.colors.textSecondary, padding: 14, font: { size: 12 } } },
      tooltip: { backgroundColor: theme.colors.surface, titleColor: theme.colors.text, bodyColor: theme.colors.textSecondary }
    }
  };

  // ── Render ─────────────────────────────────────────────────────────────────

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 space-y-8">

      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-3xl font-extrabold" style={{ color: theme.colors.text }}>
            <GradientText animationSpeed={5}>🧠 AI Insights</GradientText>
          </h1>
          <p className="mt-1 text-sm" style={{ color: theme.colors.textSecondary }}>
            Context-aware ML analytics — last 30 days of your coding behaviour
          </p>
        </div>
        <button
          onClick={fetchInsights}
          className="flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-medium transition-all"
          style={{ backgroundColor: `${theme.colors.primary}20`, color: theme.colors.primary, border: `1px solid ${theme.colors.primary}44` }}
        >
          <RefreshCw className="w-4 h-4" />
          Refresh
        </button>
      </div>

      {/* Loading */}
      {loading && (
        <div className="flex items-center justify-center py-32">
          <div className="flex flex-col items-center gap-4">
            <div className="w-12 h-12 border-4 border-t-transparent rounded-full animate-spin"
              style={{ borderColor: `${theme.colors.primary}44`, borderTopColor: theme.colors.primary }} />
            <p style={{ color: theme.colors.textSecondary }}>Computing insights…</p>
          </div>
        </div>
      )}

      {/* Error */}
      {!loading && error && (
        <div className="rounded-2xl p-6 text-center" style={{ backgroundColor: '#ef444420', border: '1px solid #ef444444' }}>
          <AlertTriangle className="w-8 h-8 mx-auto mb-2 text-red-400" />
          <p className="text-red-400">{error}</p>
        </div>
      )}

      {/* Empty state */}
      {!loading && !error && (!data || data.totalActivities === 0) && <EmptyState theme={theme} />}

      {/* Content */}
      {!loading && !error && data && data.totalActivities > 0 && (
        <div className="space-y-8">

          {/* Score row */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <ScoreGauge label="Productivity" score={data.productivityScore} color="#6366f1" icon={<Zap className="w-4 h-4" />} />
            <ScoreGauge label="Consistency"  score={data.consistencyScore}  color="#10b981" icon={<Target className="w-4 h-4" />} />
            <StatCard
              label="Context Switches" value={data.contextSwitching.switchCount}
              sub="last 7 days" icon={<GitBranch className="w-5 h-5" />} color="#f59e0b"
            />
            <StatCard
              label="Peak Window" value={data.peakWindow.label}
              sub={`${data.peakWindow.totalLines} lines`} icon={<Clock className="w-5 h-5" />} color="#3b82f6"
            />
          </div>

          {/* AI Insight cards */}
          <div
            className="rounded-2xl p-6 space-y-3"
            style={{ backgroundColor: `${theme.colors.surface}cc`, border: `1px solid ${theme.colors.border}` }}
          >
            <div className="flex items-center gap-2 mb-4">
              <Lightbulb className="w-5 h-5" style={{ color: '#f59e0b' }} />
              <h2 className="text-lg font-bold" style={{ color: theme.colors.text }}>AI Insight Cards</h2>
            </div>
            <div className="grid sm:grid-cols-2 gap-3">
              {data.insights.map((insight, i) => (
                <InsightCard key={i} text={insight} idx={i} />
              ))}
            </div>
          </div>

          {/* Donut charts row */}
          <div className="grid md:grid-cols-2 gap-6">

            {/* Category breakdown */}
            <div
              className="rounded-2xl p-6"
              style={{ backgroundColor: `${theme.colors.surface}cc`, border: `1px solid ${theme.colors.border}` }}
            >
              <div className="flex items-center gap-2 mb-4">
                <Activity className="w-5 h-5" style={{ color: '#6366f1' }} />
                <h2 className="text-lg font-bold" style={{ color: theme.colors.text }}>Activity Categories</h2>
              </div>
              <div style={{ height: 240 }}>
                {categoryDonutData && <Doughnut data={categoryDonutData} options={donutOptions} />}
              </div>
              <div className="mt-4 space-y-2">
                {data.categoryBreakdown.map(c => (
                  <div key={c.category} className="flex items-center justify-between text-sm">
                    <span style={{ color: theme.colors.text }}>
                      {CATEGORY_META[c.category]?.emoji} {CATEGORY_META[c.category]?.label ?? c.category}
                    </span>
                    <span className="font-semibold" style={{ color: CATEGORY_META[c.category]?.color }}>
                      {c.hours}h ({c.percentage}%)
                    </span>
                  </div>
                ))}
              </div>
            </div>

            {/* Cognitive phase distribution */}
            <div
              className="rounded-2xl p-6"
              style={{ backgroundColor: `${theme.colors.surface}cc`, border: `1px solid ${theme.colors.border}` }}
            >
              <div className="flex items-center gap-2 mb-4">
                <Brain className="w-5 h-5" style={{ color: '#8b5cf6' }} />
                <h2 className="text-lg font-bold" style={{ color: theme.colors.text }}>Cognitive Phases</h2>
              </div>
              <div style={{ height: 240 }}>
                {phaseDonutData && <Doughnut data={phaseDonutData} options={donutOptions} />}
              </div>
              <div className="mt-4 space-y-2">
                {data.phaseDistribution.map(p => (
                  <div key={p.phase} className="flex items-center justify-between text-sm">
                    <span style={{ color: theme.colors.text }}>
                      {PHASE_META[p.phase]?.label ?? p.phase}
                    </span>
                    <span className="font-semibold" style={{ color: PHASE_META[p.phase]?.color }}>
                      {p.count} sessions ({p.percentage}%)
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* Focus trend */}
          <div
            className="rounded-2xl p-6"
            style={{ backgroundColor: `${theme.colors.surface}cc`, border: `1px solid ${theme.colors.border}` }}
          >
            <div className="flex items-center gap-2 mb-4">
              <TrendingUp className="w-5 h-5" style={{ color: '#6366f1' }} />
              <h2 className="text-lg font-bold" style={{ color: theme.colors.text }}>Focus Score Trend (Last 7 Days)</h2>
            </div>
            <div style={{ height: 220 }}>
              {focusTrendData && (
                <Line data={focusTrendData} options={{
                  ...chartOptions,
                  scales: {
                    ...chartOptions.scales,
                    y: { ...chartOptions.scales.y, min: 0, max: 100, ticks: { ...chartOptions.scales.y.ticks, callback: (v: any) => `${v}%` } }
                  }
                }} />
              )}
            </div>
          </div>

          {/* Category stacked bar trend */}
          <div
            className="rounded-2xl p-6"
            style={{ backgroundColor: `${theme.colors.surface}cc`, border: `1px solid ${theme.colors.border}` }}
          >
            <div className="flex items-center gap-2 mb-4">
              <Users2 className="w-5 h-5" style={{ color: '#10b981' }} />
              <h2 className="text-lg font-bold" style={{ color: theme.colors.text }}>Daily Category Breakdown (Last 7 Days)</h2>
            </div>
            <div style={{ height: 240 }}>
              {categoryTrendData && (
                <Bar data={categoryTrendData} options={{
                  ...chartOptions,
                  plugins: { ...chartOptions.plugins, legend: { ...chartOptions.plugins.legend, position: 'bottom' } },
                  scales: {
                    ...chartOptions.scales,
                    y: { ...chartOptions.scales.y, stacked: true, ticks: { ...chartOptions.scales.y.ticks, callback: (v: any) => `${v}h` } },
                    x: { ...chartOptions.scales.x, stacked: true }
                  }
                }} />
              )}
            </div>
          </div>

        </div>
      )}
    </div>
  );
}
