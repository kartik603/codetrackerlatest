/**
 * mlClassifier.js
 * Rule-based ML classifier for CodeTrackr activity context-awareness.
 *
 * Classifies each Activity document into:
 *   category      : 'dsa' | 'project' | 'debugging' | 'learning' | 'unknown'
 *   cognitivePhase: 'thinking' | 'coding' | 'debugging' | 'distraction' | 'unknown'
 *
 * Also provides group-level analytics helpers.
 */

// ─── Keyword dictionaries ───────────────────────────────────────────────────

const DSA_KEYWORDS = [
  'leetcode', 'hackerrank', 'codeforces', 'atcoder', 'codechef',
  'competitive', 'dsa', 'algo', 'algorithm', 'algorithms',
  'dp', 'dynamic-programming', 'dynamicprogramming',
  'graph', 'graphs', 'tree', 'trees', 'trie',
  'sort', 'sorting', 'binary-search', 'binarysearch',
  'heap', 'stack', 'queue', 'linkedlist', 'linked-list',
  'backtrack', 'backtracking', 'recursion',
  'greedy', 'divide-and-conquer',
  'solution', 'solutions', 'problem', 'problems',
  'contest', 'challenge', 'interview', 'practice'
];

const PROJECT_KEYWORDS = [
  'src', 'app', 'frontend', 'backend', 'server',
  'components', 'pages', 'routes', 'models', 'controllers',
  'services', 'middleware', 'api', 'utils', 'helpers',
  'feature', 'module', 'lib', 'library',
  'react', 'vue', 'angular', 'express', 'fastapi',
  'django', 'rails', 'spring', 'next', 'nuxt',
  'main', 'index', 'app', 'config', 'setup'
];

const DEBUGGING_KEYWORDS = [
  'fix', 'bug', 'patch', 'hotfix', 'bugfix',
  'debug', 'debugging', 'error', 'errors',
  '.test.', '.spec.', '__tests__', 'test', 'tests',
  'jest', 'mocha', 'pytest', 'unittest',
  'log', 'logs', 'logger', 'logging',
  'exception', 'stacktrace', 'crash', 'issue'
];

const LEARNING_KEYWORDS = [
  'tutorial', 'tutorials', 'course', 'courses',
  'learn', 'learning', 'study', 'studying',
  'playground', 'sandbox', 'experiment', 'experiments',
  'exercise', 'exercises', 'example', 'examples',
  'demo', 'sample', 'scratch', 'practice',
  'notes', 'notebook', 'colab'
];

// Languages strongly associated with competitive programming
const DSA_LANGUAGES = new Set(['cpp', 'c', 'java', 'python']);
// Languages strongly associated with web/app projects
const PROJECT_LANGUAGES = new Set([
  'javascript', 'typescript', 'go', 'rust', 'kotlin', 'swift',
  'php', 'ruby', 'dart', 'csharp', 'cs'
]);

// ─── Helpers ────────────────────────────────────────────────────────────────

function normalize(str) {
  return (str || '').toLowerCase().replace(/[^a-z0-9]/g, ' ');
}

function countKeywords(text, keywords) {
  const n = normalize(text);
  return keywords.filter(kw => n.includes(kw)).length;
}

function pathSignal(activity) {
  const combined = [
    activity.fileName || '',
    activity.projectName || '',
    activity.fileType || ''
  ].join(' ');
  return {
    dsa:       countKeywords(combined, DSA_KEYWORDS),
    project:   countKeywords(combined, PROJECT_KEYWORDS),
    debugging: countKeywords(combined, DEBUGGING_KEYWORDS),
    learning:  countKeywords(combined, LEARNING_KEYWORDS)
  };
}

function languageSignal(activity) {
  const lang = normalize(activity.language || '');
  const scores = { dsa: 0, project: 0, debugging: 0, learning: 0 };

  // Jupyter notebook → learning
  if (activity.fileType === 'ipynb' || lang === 'jupyter') {
    scores.learning += 3;
    return scores;
  }
  if (DSA_LANGUAGES.has(lang)) scores.dsa += 1;
  if (PROJECT_LANGUAGES.has(lang)) scores.project += 1;
  return scores;
}

function behaviorSignal(activity) {
  const duration   = Number(activity.duration) || 0;    // seconds
  const added      = Number(activity.linesAdded) || 0;
  const removed    = Number(activity.linesRemoved) || 0;
  const totalLines = added + removed;
  const scores     = { dsa: 0, project: 0, debugging: 0, learning: 0 };

  // Short intense session (< 10 min) with edits → likely DSA burst
  if (duration < 600 && totalLines > 10) scores.dsa += 1;

  // Long session (> 20 min) → likely project
  if (duration > 1200) scores.project += 1;

  // More removals than additions → debugging
  if (removed > added * 1.5 && totalLines > 5) scores.debugging += 2;

  // Markdown / README → learning
  const fn = normalize(activity.fileName || '');
  if (fn.includes('readme') || fn.endsWith('md') || fn.endsWith('txt')) {
    scores.learning += 2;
  }

  return scores;
}

function terminalSignal(activity) {
  const t = activity.terminalAnalytics || {};
  const scores = { dsa: 0, project: 0, debugging: 0, learning: 0 };

  const gcc  = Number(t.commandUsage?.gcc)  || 0;
  const java = Number(t.commandUsage?.java) || 0;
  const npm  = Number(t.commandUsage?.npm)  || 0;
  const git  = Number(t.commandUsage?.git)  || 0;
  const test = Number(t.testRuns)           || 0;
  const dbg  = Number(t.debuggingSessions)  || 0;
  const errs = Number(t.terminalErrorCount) || 0;

  if (gcc + java > 0)     scores.dsa       += 2;
  if (npm + git > 2)      scores.project   += 2;
  if (test > 0 || dbg > 0) scores.debugging += 2;
  if (errs > 3)           scores.debugging += 1;

  return scores;
}

// ─── Category Classifier ────────────────────────────────────────────────────

/**
 * Classify a single activity into a category.
 * Returns { category, confidence, signals }
 */
function classifyCategory(activity) {
  const path = pathSignal(activity);
  const lang = languageSignal(activity);
  const behav = behaviorSignal(activity);
  const term = terminalSignal(activity);

  const scores = {
    dsa:       path.dsa * 3       + lang.dsa * 2       + behav.dsa       + term.dsa,
    project:   path.project * 3   + lang.project * 2   + behav.project   + term.project,
    debugging: path.debugging * 3 + lang.debugging * 2 + behav.debugging + term.debugging,
    learning:  path.learning * 3  + lang.learning * 2  + behav.learning  + term.learning
  };

  const total = Object.values(scores).reduce((a, b) => a + b, 0);
  const best  = Object.entries(scores).sort((a, b) => b[1] - a[1]);

  if (total === 0) return { category: 'unknown', confidence: 0, signals: [] };

  const [topCat, topScore] = best[0];
  const confidence = Math.round((topScore / total) * 100);
  const signals = [];

  if (path[topCat] > 0) signals.push(`path_keyword(${topCat})`);
  if (lang[topCat] > 0) signals.push(`language(${topCat})`);
  if (behav[topCat] > 0) signals.push(`behavior(${topCat})`);
  if (term[topCat] > 0) signals.push(`terminal(${topCat})`);

  return { category: topCat, confidence, signals };
}

// ─── Cognitive Phase Classifier ─────────────────────────────────────────────

/**
 * Classify the cognitive phase of an activity.
 * Returns { cognitivePhase }
 */
function classifyCognitivePhase(activity) {
  const duration = Number(activity.duration) || 0;
  const added    = Number(activity.linesAdded) || 0;
  const removed  = Number(activity.linesRemoved) || 0;
  const total    = added + removed;
  const t        = activity.terminalAnalytics || {};
  const errs     = Number(t.terminalErrorCount) || 0;
  const dbg      = Number(t.debuggingSessions) || 0;

  // Distraction: very long with near-zero output
  if (duration > 1800 && total < 5 && errs === 0) return 'distraction';

  // Debugging: high removals or errors or debug sessions
  if (removed > added * 1.5 || errs > 3 || dbg > 0) return 'debugging';

  // Thinking: open file but minimal edits
  if (duration > 120 && total < 10) return 'thinking';

  // Coding: active edits
  if (added > 10 || (total > 5 && added >= removed)) return 'coding';

  return 'unknown';
}

// ─── Main Entry Point ────────────────────────────────────────────────────────

/**
 * Full classification for a single activity document.
 * Returns { category, cognitivePhase, classificationConfidence, classificationSignals }
 */
function classifyActivity(activity) {
  const { category, confidence, signals } = classifyCategory(activity);
  const cognitivePhase = classifyCognitivePhase(activity);
  return {
    category,
    cognitivePhase,
    classificationConfidence: confidence,
    classificationSignals: signals
  };
}

// ─── Productivity & Focus Metrics ────────────────────────────────────────────

/**
 * Compute a 0–100 productivity score for a list of activities (single user, single day or window).
 * Factors: output volume, session consistency, category diversity
 */
function computeProductivityScore(activities) {
  if (!activities || activities.length === 0) return 0;

  const totalDuration  = activities.reduce((s, a) => s + (Number(a.duration) || 0), 0);
  const totalLines     = activities.reduce((s, a) => s + (Number(a.linesAdded) || 0) + (Number(a.linesRemoved) || 0), 0);
  const categories     = new Set(activities.map(a => a.category).filter(c => c && c !== 'unknown'));
  const distractions   = activities.filter(a => a.cognitivePhase === 'distraction').length;
  const totalSessions  = activities.length;

  // Hours component (max at 6h → 40 pts)
  const hoursScore = Math.min(40, (totalDuration / 3600) * (40 / 6));

  // Output component (max at 500 lines → 30 pts)
  const linesScore = Math.min(30, (totalLines / 500) * 30);

  // Diversity component (2+ categories → 20 pts)
  const diversityScore = Math.min(20, categories.size * 10);

  // Focus penalty (-5 per distraction session, capped)
  const focusPenalty = Math.min(30, distractions * 5);

  const raw = hoursScore + linesScore + diversityScore - focusPenalty;
  return Math.max(0, Math.min(100, Math.round(raw)));
}

/**
 * Compute a consistency score (0–100) for a member given their daily activity map.
 * dailyHours: { 'YYYY-MM-DD': hours, ... } for last 7 days
 */
function computeConsistencyScore(dailyHours) {
  const days = Object.values(dailyHours);
  if (days.length === 0) return 0;

  const activeDays = days.filter(h => h > 0).length;
  const streakScore = (activeDays / 7) * 60; // 60 pts max for daily streaks

  // Low variance = more consistent
  const mean = days.reduce((a, b) => a + b, 0) / days.length;
  const variance = days.reduce((s, h) => s + Math.pow(h - mean, 2), 0) / days.length;
  const variancePenalty = Math.min(20, variance * 2);

  const raw = streakScore + (20 - variancePenalty) + (mean > 1 ? 20 : mean * 20);
  return Math.max(0, Math.min(100, Math.round(raw)));
}

/**
 * Detect context switching events from a sorted list of activities.
 * Returns { switchCount, switches: [{ from, to, timestamp }] }
 */
function detectContextSwitching(activities) {
  const sorted = [...activities].sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
  const switches = [];
  let prev = null;

  for (const act of sorted) {
    if (prev && act.category !== 'unknown' && prev.category !== 'unknown') {
      if (act.category !== prev.category) {
        switches.push({
          from: prev.category,
          to: act.category,
          timestamp: act.timestamp
        });
      }
    }
    if (act.category && act.category !== 'unknown') prev = act;
  }

  return { switchCount: switches.length, switches };
}

/**
 * Compute a 7-day daily focus score array.
 * activities: all activities for the user
 * Returns: [{ date, focusScore }]
 */
function computeFocusTrend(activities) {
  const dayMap = {};
  activities.forEach(a => {
    const day = new Date(a.timestamp).toISOString().split('T')[0];
    if (!dayMap[day]) dayMap[day] = [];
    dayMap[day].push(a);
  });

  const result = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const key = d.toISOString().split('T')[0];
    const dayActivities = dayMap[key] || [];
    result.push({ date: key, focusScore: computeProductivityScore(dayActivities) });
  }
  return result;
}

/**
 * Find the peak 2-hour window (most coding output) from activities.
 * Returns { startHour, endHour, totalLines, label }
 */
function findPeakWindow(activities) {
  const hourMap = {};
  activities.forEach(a => {
    const h = new Date(a.timestamp).getHours();
    hourMap[h] = (hourMap[h] || 0) + (Number(a.linesAdded) || 0) + (Number(a.linesRemoved) || 0);
  });

  let best = { startHour: 9, totalLines: 0 };
  for (let h = 0; h <= 22; h++) {
    const total = (hourMap[h] || 0) + (hourMap[h + 1] || 0);
    if (total > best.totalLines) best = { startHour: h, totalLines: total };
  }

  const label = `${String(best.startHour).padStart(2, '0')}:00–${String(best.startHour + 2).padStart(2, '0')}:00`;
  return { startHour: best.startHour, endHour: best.startHour + 2, totalLines: best.totalLines, label };
}

/**
 * Generate natural-language insight cards from activities.
 * Returns string[]
 */
function generateInsights(activities) {
  if (!activities || activities.length === 0) {
    return ['Start coding to get personalized AI insights!'];
  }

  const insights = [];
  const totalMins = activities.reduce((s, a) => s + (Number(a.duration) || 0), 0) / 60;
  const catMap = {};
  const phaseMap = {};
  const langMap = {};

  activities.forEach(a => {
    if (a.category) catMap[a.category] = (catMap[a.category] || 0) + (Number(a.duration) || 0);
    if (a.cognitivePhase) phaseMap[a.cognitivePhase] = (phaseMap[a.cognitivePhase] || 0) + 1;
    if (a.language) langMap[a.language] = (langMap[a.language] || 0) + (Number(a.duration) || 0);
  });

  // 1. Dominant category
  const topCat = Object.entries(catMap).sort((a, b) => b[1] - a[1])[0];
  if (topCat) {
    const pct = Math.round((topCat[1] / (totalMins * 60)) * 100);
    const labels = { dsa: 'problem solving (DSA)', project: 'project development', debugging: 'debugging', learning: 'learning' };
    insights.push(`🎯 ${pct}% of your time goes to ${labels[topCat[0]] || topCat[0]}. ${topCat[0] === 'debugging' ? 'Consider adding more unit tests to reduce debug time.' : 'Keep it up!'}`);
  }

  // 2. Distraction warning
  const distractionPct = Math.round(((phaseMap['distraction'] || 0) / activities.length) * 100);
  if (distractionPct > 20) {
    insights.push(`⚠️ ${distractionPct}% of your sessions show low activity (possible distractions). Try the Pomodoro technique to stay focused.`);
  }

  // 3. Context switching
  const { switchCount } = detectContextSwitching(activities);
  if (switchCount > 10) {
    insights.push(`🔄 You switched context ${switchCount} times recently. Batching similar tasks (e.g. all debugging in one block) can improve flow state.`);
  }

  // 4. Top language
  const topLang = Object.entries(langMap).sort((a, b) => b[1] - a[1])[0];
  if (topLang) {
    insights.push(`💻 Your most used language is ${topLang[0]}. Diversifying into a new language or framework can accelerate your growth.`);
  }

  // 5. Thinking phase
  const thinkingPct = Math.round(((phaseMap['thinking'] || 0) / activities.length) * 100);
  if (thinkingPct > 30) {
    insights.push(`🧠 ${thinkingPct}% of your sessions are in "thinking" mode (file open, minimal edits). This is great for deep work — just make sure to capture your ideas in code!`);
  }

  // 6. Category diversity tip
  const catCount = Object.keys(catMap).filter(c => c !== 'unknown').length;
  if (catCount === 1) {
    insights.push(`📊 You're only active in one context category. Mixing project work with DSA practice or debugging challenges can sharpen different cognitive skills.`);
  }

  return insights.slice(0, 5);
}

// ─── Group Analytics Helpers ─────────────────────────────────────────────────

const ARCHETYPES = {
  'problem-solver': { label: 'Problem Solver', icon: '🧩', description: 'Excels at algorithmic challenges and DSA' },
  'builder':        { label: 'Builder',        icon: '🏗️', description: 'Focused on project development and features' },
  'debugger':       { label: 'Debugger',       icon: '🐛', description: 'Strong at finding and fixing issues' },
  'learner':        { label: 'Learner',        icon: '📚', description: 'Actively exploring new technologies' },
  'inactive':       { label: 'Inactive',       icon: '💤', description: 'Low recent activity' }
};

/**
 * Classify a group member into a developer archetype.
 * memberActivities: Activity[] for this member (last 7 days)
 */
function classifyMemberArchetype(memberActivities) {
  if (!memberActivities || memberActivities.length === 0) return 'inactive';

  const totalMins = memberActivities.reduce((s, a) => s + (Number(a.duration) || 0), 0) / 60;
  if (totalMins < 30) return 'inactive';

  const catMap = { dsa: 0, project: 0, debugging: 0, learning: 0 };
  memberActivities.forEach(a => {
    if (a.category && catMap[a.category] !== undefined) {
      catMap[a.category] += Number(a.duration) || 0;
    }
  });

  const top = Object.entries(catMap).sort((a, b) => b[1] - a[1])[0];
  const archMap = { dsa: 'problem-solver', project: 'builder', debugging: 'debugger', learning: 'learner' };
  return archMap[top[0]] || 'builder';
}

/**
 * Compute group health score (0–100).
 * members: [{ activities: Activity[], dailyHours: {...} }]
 */
function computeGroupHealthScore(members) {
  if (!members || members.length === 0) return 0;

  const activeMemberCount = members.filter(m => m.activities && m.activities.length > 0).length;
  const activityRate = activeMemberCount / members.length; // 0–1

  const avgConsistency = members.reduce((s, m) => s + computeConsistencyScore(m.dailyHours || {}), 0) / members.length;

  // Category diversity across group
  const groupCats = new Set();
  members.forEach(m => (m.activities || []).forEach(a => {
    if (a.category && a.category !== 'unknown') groupCats.add(a.category);
  }));
  const diversityScore = Math.min(25, groupCats.size * 6.25);

  const raw = (activityRate * 40) + (avgConsistency * 0.35) + diversityScore;
  return Math.max(0, Math.min(100, Math.round(raw)));
}

/**
 * Generate skill gap analysis for a group.
 * members: [{ name, activities: Activity[] }]
 * Returns: string[] of gap insight strings
 */
function generateSkillGapInsights(members) {
  const insights = [];
  const groupLangMap = {};
  const groupCatMap  = {};

  members.forEach(m => {
    (m.activities || []).forEach(a => {
      if (a.language) groupLangMap[a.language] = (groupLangMap[a.language] || 0) + (Number(a.duration) || 0);
      if (a.category && a.category !== 'unknown') groupCatMap[a.category] = (groupCatMap[a.category] || 0) + 1;
    });
  });

  const totalDuration = Object.values(groupLangMap).reduce((a, b) => a + b, 0);

  // JS/TS dominance
  const jsDuration = (groupLangMap['javascript'] || 0) + (groupLangMap['typescript'] || 0);
  if (totalDuration > 0 && jsDuration / totalDuration > 0.7) {
    insights.push('80%+ of group time is JavaScript/TypeScript — consider backend or systems programming diversity.');
  }

  // Missing DSA
  if ((groupCatMap['dsa'] || 0) === 0) {
    insights.push('No members are doing DSA/algorithmic practice — great for interview prep!');
  }

  // Missing debugging investment
  if ((groupCatMap['debugging'] || 0) < members.length) {
    insights.push('Low debugging activity across group — consider adding automated tests to catch issues earlier.');
  }

  // Language diversity
  const langCount = Object.keys(groupLangMap).length;
  if (langCount < 3) {
    insights.push(`Group uses only ${langCount} language(s). Adding Python or Go can open new problem domains.`);
  }

  return insights;
}

module.exports = {
  classifyActivity,
  classifyCategory,
  classifyCognitivePhase,
  computeProductivityScore,
  computeConsistencyScore,
  detectContextSwitching,
  computeFocusTrend,
  findPeakWindow,
  generateInsights,
  classifyMemberArchetype,
  computeGroupHealthScore,
  generateSkillGapInsights,
  ARCHETYPES
};
