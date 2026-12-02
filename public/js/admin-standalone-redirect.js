/**
 * When an admin tool page is opened directly (not inside a hub iframe),
 * redirect to the appropriate hub + hash. Skip when ?adminEmbed=1 (iframe).
 */
(function () {
    'use strict';
    try {
        if (new URLSearchParams(window.location.search).get('adminEmbed') === '1') return;
        var file = (window.location.pathname.split('/').pop() || '').toLowerCase();
        var targets = {
            'admin-users.html': 'admin-hr-hub.html#users',
            'admin-teacher-assessments.html': 'admin-hr-hub.html#assessments',
            'admin-teacher-pipeline.html': 'admin-hr-hub.html#pipeline',
            'admin-affiliate-pipeline.html': 'admin-hr-hub.html#affiliate-pipeline',
            'admin-payroll.html': 'admin-accounting-hub.html#payroll',
            'admin-unique-link-commission.html': 'admin-marketing-hub.html',
            'admin-referral-leaderboard.html': 'admin-marketing-hub.html#leaderboard',
            'admin-affiliates.html': 'admin-hr-hub.html?open=affiliates#users',
            'admin-student-subscriptions.html': 'admin-accounting-hub.html#subscriptions',
            'admin-money-split.html': 'admin-accounting-hub.html#money-split',
            'admin-lessons-library.html': 'admin-qa-hub.html#library',
            'admin-incidents.html': 'admin-qa-hub.html#sos'
        };
        var t = targets[file];
        if (t) window.location.replace(t);
    } catch (e) {}
})();
