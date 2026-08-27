/**
 * mlAnalytics.js
 * Routes for context-aware ML-based analytics.
 *
 * Individual routes (authenticated via cookie session):
 *   GET /api/ml/:userId           — full ML insight summary for a user
 *   GET /api/ml/:userId/history   — daily category breakdown last 30 days
 *
 * Group routes (leader-only analytics):
 *   GET /api/ml/group/:groupId    — group health, archetypes, skill gaps
 */

const express = require('express');
const router  = express.Router();
const Activity    = require('../models/Activity');
const Group       = require('../models/Group');
const GroupMember = require('../models/GroupMember');
const { isAuthenticated } = require('../middleware/auth');
const {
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
} = require('../services/mlClassifier');

// ─── Helpers ─────────────────────────────────────────────────────────────────

function getDailyHoursMap(activities, days = 7) {
    const map = {};
    for (let i = days - 1; i >= 0; i--) {
        const d = new Date();
        d.setDate(d.getDate() - i);
        map[d.toISOString().split('T')[0]] = 0;
    }
    activities.forEach(a => {
        const key = new Date(a.timestamp).toISOString().split('T')[0];
        if (key in map) map[key] += (Number(a.duration) || 0) / 3600;
    });
    return map;
}

// ─── Individual User ML Insights ─────────────────────────────────────────────

/**
 * GET /api/ml/:userId
 * Full ML insight summary for the authenticated user.
 */
router.get('/:userId', isAuthenticated, async (req, res) => {
    try {
        const { userId } = req.params;

        // Security: users can only access their own ML data
        if (req.user._id.toString() !== userId) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        // Pull last 30 days of activities (with ML fields)
        const since = new Date();
        since.setDate(since.getDate() - 30);

        const activities = await Activity.find({
            userId,
            timestamp: { $gte: since }
        }).sort({ timestamp: -1 });

        // Last 7 days for focus trend
        const sevenDaysSince = new Date();
        sevenDaysSince.setDate(sevenDaysSince.getDate() - 7);
        const recentActivities = activities.filter(a => new Date(a.timestamp) >= sevenDaysSince);

        // ── Category breakdown ────────────────────────────────────────────
        const catMap = { dsa: 0, project: 0, debugging: 0, learning: 0, unknown: 0 };
        activities.forEach(a => {
            const cat = a.category || 'unknown';
            catMap[cat] = (catMap[cat] || 0) + (Number(a.duration) || 0);
        });
        const totalDuration = Object.values(catMap).reduce((a, b) => a + b, 0) || 1;
        const categoryBreakdown = Object.entries(catMap)
            .filter(([cat]) => cat !== 'unknown')
            .map(([category, seconds]) => ({
                category,
                hours: parseFloat((seconds / 3600).toFixed(2)),
                percentage: Math.round((seconds / totalDuration) * 100)
            }))
            .sort((a, b) => b.hours - a.hours);

        // ── Cognitive phase distribution ──────────────────────────────────
        const phaseMap = { thinking: 0, coding: 0, debugging: 0, distraction: 0, unknown: 0 };
        activities.forEach(a => {
            const phase = a.cognitivePhase || 'unknown';
            phaseMap[phase] = (phaseMap[phase] || 0) + 1;
        });
        const totalSessions = activities.length || 1;
        const phaseDistribution = Object.entries(phaseMap)
            .filter(([phase]) => phase !== 'unknown')
            .map(([phase, count]) => ({
                phase,
                count,
                percentage: Math.round((count / totalSessions) * 100)
            }));

        // ── Scores ────────────────────────────────────────────────────────
        const productivityScore = computeProductivityScore(recentActivities);

        const dailyHours = getDailyHoursMap(recentActivities, 7);
        const consistencyScore = computeConsistencyScore(dailyHours);

        // ── Focus trend (last 7 days) ─────────────────────────────────────
        const focusTrend = computeFocusTrend(recentActivities);

        // ── Context switching ─────────────────────────────────────────────
        const { switchCount, switches } = detectContextSwitching(recentActivities);

        // ── Peak window ───────────────────────────────────────────────────
        const peakWindow = findPeakWindow(recentActivities);

        // ── AI Insight cards ──────────────────────────────────────────────
        const insights = generateInsights(recentActivities);

        // ── Category trend (daily breakdown last 7 days) ──────────────────
        const categoryTrend = [];
        for (let i = 6; i >= 0; i--) {
            const d = new Date();
            d.setDate(d.getDate() - i);
            const dayKey = d.toISOString().split('T')[0];
            const dayActs = recentActivities.filter(a =>
                new Date(a.timestamp).toISOString().split('T')[0] === dayKey
            );
            const cats = { dsa: 0, project: 0, debugging: 0, learning: 0 };
            dayActs.forEach(a => {
                if (a.category && cats[a.category] !== undefined) {
                    cats[a.category] += (Number(a.duration) || 0) / 3600;
                }
            });
            categoryTrend.push({
                date: dayKey,
                label: d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }),
                ...cats
            });
        }

        res.json({
            categoryBreakdown,
            phaseDistribution,
            productivityScore,
            consistencyScore,
            focusTrend,
            contextSwitching: { switchCount, recentSwitches: switches.slice(0, 10) },
            peakWindow,
            insights,
            categoryTrend,
            totalActivities: activities.length,
            periodDays: 30
        });

    } catch (err) {
        console.error('ML analytics error:', err);
        res.status(500).json({ message: 'Error computing ML analytics', error: err.message });
    }
});

/**
 * GET /api/ml/:userId/history
 * Daily category breakdown for the last 30 days.
 */
router.get('/:userId/history', isAuthenticated, async (req, res) => {
    try {
        const { userId } = req.params;
        if (req.user._id.toString() !== userId) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        const since = new Date();
        since.setDate(since.getDate() - 30);

        const activities = await Activity.find({
            userId,
            timestamp: { $gte: since }
        });

        const history = [];
        for (let i = 29; i >= 0; i--) {
            const d = new Date();
            d.setDate(d.getDate() - i);
            const dayKey = d.toISOString().split('T')[0];
            const dayActs = activities.filter(a =>
                new Date(a.timestamp).toISOString().split('T')[0] === dayKey
            );
            const cats = { dsa: 0, project: 0, debugging: 0, learning: 0 };
            dayActs.forEach(a => {
                if (a.category && cats[a.category] !== undefined) {
                    cats[a.category] += (Number(a.duration) || 0) / 3600;
                }
            });
            history.push({
                date: dayKey,
                label: d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
                ...cats,
                total: Object.values(cats).reduce((a, b) => a + b, 0),
                productivityScore: computeProductivityScore(dayActs)
            });
        }

        res.json({ history });
    } catch (err) {
        console.error('ML history error:', err);
        res.status(500).json({ message: 'Error computing history', error: err.message });
    }
});

// ─── Group ML Analytics ───────────────────────────────────────────────────────

/**
 * GET /api/ml/group/:groupId
 * Group leader ML analytics — archetypes, health score, skill gaps, member comparison.
 */
router.get('/group/:groupId', isAuthenticated, async (req, res) => {
    try {
        const { groupId } = req.params;

        // Verify requester is a group member
        const membership = await GroupMember.findOne({ groupId, userId: req.user._id });
        if (!membership) {
            return res.status(403).json({ message: 'You must be a group member to view analytics' });
        }

        const group = await Group.findById(groupId).populate('createdBy', 'name email');
        if (!group) return res.status(404).json({ message: 'Group not found' });

        const isLeader = group.createdBy._id.toString() === req.user._id.toString();

        // Get all members
        const groupMembers = await GroupMember.find({ groupId }).populate('userId', 'name email');

        const since = new Date();
        since.setDate(since.getDate() - 7);

        // Build per-member data
        const memberData = await Promise.all(groupMembers.map(async (gm) => {
            const memberId = gm.userId._id.toString();
            const memberActivities = await Activity.find({
                userId: memberId,
                timestamp: { $gte: since }
            });

            const dailyHours = getDailyHoursMap(memberActivities, 7);
            const archetype  = classifyMemberArchetype(memberActivities);
            const consistency = computeConsistencyScore(dailyHours);
            const productivity = computeProductivityScore(memberActivities);

            // Category breakdown for this member
            const catTotals = { dsa: 0, project: 0, debugging: 0, learning: 0 };
            memberActivities.forEach(a => {
                if (a.category && catTotals[a.category] !== undefined) {
                    catTotals[a.category] += (Number(a.duration) || 0) / 3600;
                }
            });

            // Language map
            const langMap = {};
            memberActivities.forEach(a => {
                if (a.language) langMap[a.language] = (langMap[a.language] || 0) + (Number(a.duration) || 0) / 3600;
            });
            const topLanguages = Object.entries(langMap)
                .sort((a, b) => b[1] - a[1])
                .slice(0, 3)
                .map(([lang, hours]) => ({ lang, hours: parseFloat(hours.toFixed(2)) }));

            // Daily activity for heatmap
            const heatmap = Object.entries(dailyHours).map(([date, hours]) => ({
                date,
                hours: parseFloat(hours.toFixed(2))
            }));

            const totalHours = memberActivities.reduce((s, a) => s + (Number(a.duration) || 0), 0) / 3600;

            return {
                userId: memberId,
                name: gm.userId.name,
                email: gm.userId.email,
                archetype,
                archetypeInfo: ARCHETYPES[archetype],
                consistency,
                productivity,
                totalHours: parseFloat(totalHours.toFixed(2)),
                categoryBreakdown: catTotals,
                topLanguages,
                heatmap,
                activities: memberActivities  // keep reference for group calcs, not sent to client
            };
        }));

        // Compute group-level metrics
        const groupHealthScore = computeGroupHealthScore(
            memberData.map(m => ({ activities: m.activities, dailyHours: getDailyHoursMap(m.activities, 7) }))
        );
        const skillGapInsights = generateSkillGapInsights(memberData);

        // Archetype distribution
        const archetypeDist = {};
        memberData.forEach(m => {
            archetypeDist[m.archetype] = (archetypeDist[m.archetype] || 0) + 1;
        });

        // Strip activities array before sending (too large)
        const memberProfiles = memberData.map(({ activities: _, ...rest }) => rest);

        // Sort by productivity for leaderboard
        memberProfiles.sort((a, b) => b.totalHours - a.totalHours);

        res.json({
            groupId,
            groupName: group.name,
            isLeader,
            groupHealthScore,
            memberCount: memberProfiles.length,
            activeMembers: memberProfiles.filter(m => m.totalHours > 0).length,
            archetypeDistribution: archetypeDist,
            skillGapInsights,
            members: memberProfiles,
            periodDays: 7
        });

    } catch (err) {
        console.error('Group ML analytics error:', err);
        res.status(500).json({ message: 'Error computing group ML analytics', error: err.message });
    }
});

module.exports = router;
