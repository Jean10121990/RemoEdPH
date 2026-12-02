/**
 * RemoEd FAQ — single source of truth for faq.html + Remo AI Assistant.
 * Update questions/answers here; the FAQ page and chatbot pick them up automatically.
 */
(function (global) {
  'use strict';

  var RemoedFaqData = {
    title: 'RemoEd: Frequently Asked Questions (FAQ)',
    updatedLabel: 'September 2026',
    intro:
      'Welcome to the RemoEd FAQ. This guide covers who we are, our values, curriculum tracks, lesson flow, and enrollment plans. Content can be updated anytime in js/remoed-faq-data.js.',

    sections: [
      {
        id: 'general',
        title: '1. General Information',
        items: [
          {
            id: 'what-is-remoed',
            q: 'What is RemoEd?',
            keywords: [
              'what is remoed',
              'about remoed',
              'remoedph',
              'what is remoedph',
              'who is remoed',
              'online esl',
            ],
            weight: 4,
            a:
              'RemoEdPH is a Filipino online ESL (English as a Second Language) start-up initially targeted for young learners ages 3–6. The platform delivers high-quality education to Asian markets, including Taiwan, Japan, South Korea, and Vietnam.\n\n' +
              'Its mission is to provide an accessible, God-centered online education that builds English proficiency, moral integrity, and environmental stewardship.',
          },
          {
            id: 'mascots',
            q: 'Who are the characters and mascots of RemoEd?',
            keywords: [
              'mascot',
              'mascots',
              'characters',
              'who is ed',
              'who is remo',
              'sofie',
              'grace',
              'eco-robot',
            ],
            weight: 4,
            a:
              'To make learning interactive and fun, RemoEd uses several mascots:\n\n' +
              '• **Ed** — A young boy who is the main star and represents the students.\n' +
              '• **Remo** — An Eco-Robot who accompanies Ed on his adventures throughout the lessons.\n' +
              '• **Sofie** — A young, friendly girl who enjoys telling stories and making friends.\n' +
              '• **Grace** — A teacher character who educates Ed and represents RemoEd’s real-life teachers utilizing the HEART pedagogy.',
          },
        ],
      },
      {
        id: 'culture',
        title: '2. Culture and Core Values',
        items: [
          {
            id: 'principles',
            q: 'What are the foundational principles of RemoEd?',
            keywords: [
              'core values',
              'foundational principles',
              'christian',
              'worldview',
              'servant-leader',
              'servant leader',
              'culture',
            ],
            weight: 4,
            a:
              'RemoEd is built upon a Christian worldview. The institution upholds the biblical distinction of gender as male and female across its corporate conduct, classroom instruction, and curriculum.\n\n' +
              'Teachers act as **servant-leaders** who lead with humility and prioritize their students’ best interests above themselves.',
          },
          {
            id: 'heart',
            q: 'What is the H.E.A.R.T. Framework?',
            keywords: [
              'heart',
              'h.e.a.r.t',
              'heart framework',
              'hospitality',
              'excellence in learning',
              'affectionate',
              'togetherness',
            ],
            weight: 5,
            a:
              'Our educators teach using the **H.E.A.R.T.** framework to nurture character and confidence:\n\n' +
              '• **H — Hospitality & Honor** — Creating a warm, welcoming environment with a gentle spirit.\n' +
              '• **E — Excellence in Learning** — Pursuing high standards of global English proficiency with creative, inclusive methods.\n' +
              '• **A — Affectionate Relationships** — Building trust with students through patience and empathy.\n' +
              '• **R — Respectful Community** — Addressing conflicts with integrity, fairness, and reconciliation.\n' +
              '• **T — Togetherness Across Cultures** — Encouraging cross-cultural curiosity and reminding students that English connects the world.',
          },
        ],
      },
      {
        id: 'curriculum',
        title: '3. Curriculum and Learning Experience',
        items: [
          {
            id: 'levels',
            q: 'What are the different Curriculum Levels?',
            keywords: [
              'curriculum levels',
              'little seeds',
              'sprouts',
              'saplings',
              'young steward',
              'level 1',
              'level 2',
              'level 3',
              'level 4',
              'age 3',
              'age 4',
              'age 5',
              'age 6',
            ],
            weight: 4,
            a:
              'RemoEd structures its curriculum into four developmental stages:\n\n' +
              '• **Level 1 (Little Seeds)** — A–Z phonics, single-word vocabulary, tracing lines, and early environmental awareness (e.g. “Bye-bye screen”, nature appreciation).\n' +
              '• **Level 2 (Sprouts)** — Tracing full letters, simple identity phrases (“I am…”), basic energy saving, and days of the week.\n' +
              '• **Level 3 (Saplings)** — Phonics blending, writing first names, reading short sentences, sorting trash, and anti-bullying awareness.\n' +
              '• **Level 4 (Young Stewards)** — Action verbs, recycling routines, places and nouns, and deeper reading with CVC words.\n' +
              '• **RemoEd Pre-teens (Levels 5–10)** — Ages 7–12. The levels are listed. Months and lessons are not open yet.',
          },
          {
            id: 'lesson-flow',
            q: 'How is a typical lesson structured?',
            keywords: [
              'typical lesson',
              'lesson flow',
              'young kids lesson',
              'older kids lesson',
              'mini-dialogue',
              'warmup song',
            ],
            weight: 4,
            a:
              'Lessons are tailored to the student’s level:\n\n' +
              '**Levels 0–2 (younger kids)**\n' +
              'Warm-up song or video → introduce 3–5 vocabulary words → picture drills → 2-line mini-dialogue → quick game/quiz → goodbye review.\n\n' +
              '**Levels 3–6 (older kids)**\n' +
              'Interactive warm-up question → reading passage → 5–8 new words → grammar focus → speaking/roleplay → short writing → review and reward.\n\n' +
              'Live RemoEd classes are typically **25 minutes** — keep energy high and one clear goal per session.',
          },
          {
            id: 'parents-students',
            q: 'What are the guidelines for Parents and Students?',
            keywords: [
              'parents',
              'parent guidelines',
              'student guidelines',
              'expectations',
              'classroom conduct',
            ],
            weight: 3,
            a:
              '**Parents** are asked to partner with teachers to foster a positive environment, encourage respect for all cultural backgrounds, support their child with kindness, and celebrate progress and effort.\n\n' +
              '**Students** are expected to be kind and respectful, listen carefully, ask questions, and have fun exploring new things.',
          },
          {
            id: 'live-vs-app',
            q: 'How is a live class different from a learning app?',
            keywords: ['app', 'live class', 'difference'],
            weight: 3,
            a: 'A live class is 25 minutes with a real teacher. It is not a recording or an app the child taps through alone.',
          },
          {
            id: 'first-class-fit',
            q: 'What if the first live class is not a fit?',
            keywords: ['guarantee', 'first class', 'not a fit'],
            weight: 3,
            a: 'We will confirm this before launch.',
          },
          {
            id: 'teacher-checks',
            q: 'How are teachers checked, and can a parent sit in?',
            keywords: ['teacher check', 'safety', 'sit in', 'parent'],
            weight: 3,
            a: 'Teachers are reviewed before they join the schedule. A parent may sit with the child during a live class.',
          },
          {
            id: 'how-to-pay',
            q: 'How do we pay?',
            keywords: ['payment', 'pay', 'maribank'],
            weight: 3,
            a: 'Pay from any country by scanning the MariBank QR on the Credits page. We will confirm any other payment methods before launch.',
          },
          {
            id: 'cancel-refund',
            q: 'What is the cancellation and refund policy?',
            keywords: ['cancel', 'refund', 'cancellation'],
            weight: 3,
            a:
              'A completed 25-minute live lesson is non-refundable. Cancel or reschedule free at least 24 hours before class time in Philippine time (UTC+8). A later cancel or a no-show uses the credit. A tutor absence or a verified platform failure restores the credit or moves the class at no charge.\n\n' +
              'Credits last for the plan: Spark 1 month, Steady 3, Scholar 6, Summit 12. One 3-month extension is available after a parent progress check-in call.\n\n' +
              'When Korean law governs the purchase, a parent may request a refund within 7 days: full if no lesson was used, otherwise pro-rata for unused credits. Outside that window, a refund is only for repeated, documented RemoEd PH failures that rescheduling cannot resolve. The full text is on the Terms of Service page.',
          },
          {
            id: 'free-lesson-vs-class',
            q: "What's the difference between the free lesson and a live class?",
            keywords: ['free lesson', 'live class', 'interactive'],
            weight: 4,
            a: 'The free lesson is a short interactive lesson on the site after the assessment. A live class is 25 minutes with a teacher, booked after you choose a plan.',
          },
          {
            id: 'free-lesson-really-free',
            q: 'Is the free lesson really free?',
            keywords: ['free', 'no card', 'payment'],
            weight: 4,
            a: 'Yes. The assessment and the free interactive lesson do not need a card. A live class is a separate paid plan.',
          },
        ],
      },
      {
        id: 'plans',
        title: '4. Subscription Plans',
        items: [
          {
            id: 'plans-pricing',
            q: 'What are the available enrollment plans?',
            keywords: [
              'subscription',
              'plans',
              'pricing',
              'enrollment',
              'remospark',
              'remosteady',
              'remoscholar',
              'remosummit',
              'how much',
              'tuition',
              'bundle',
            ],
            weight: 5,
            a:
              'RemoEd offers four flexible learning bundles (prices in USD; checkout may show PHP estimates):\n\n' +
              '• **RemoSpark (Starter)** — **1 month** · **22 lessons** · **22 × ₱350 = ₱7,700**\n' +
              '• **RemoSteady (Progress)** — **3 months** · **66 lessons** · **66 × ₱340 = ₱22,440**\n' +
              '• **RemoScholar (Mastery)** — **6 months** · **132 lessons** · **132 × ₱330 = ₱43,560**\n' +
              '• **RemoSummit (Ultimate)** — **12 months** · **264 lessons** · **264 × ₱320 = ₱84,480**\n\n' +
              'If lessons are still unfinished at the end, a parent can ask the teacher for one **3-month extension** after a video call about the student\'s progress.\n\n' +
              'Families can review live plan cards on the RemoEd home page (#plans) or during student registration.',
          },
          {
            id: 'plans-validity',
            q: 'Do unused lesson credits expire?',
            keywords: [
              'expire',
              'expiration',
              'validity',
              'unused credits',
              'credits expire',
              'valid for',
            ],
            weight: 4,
            a:
              'Yes. Credits last for the plan length: Spark 1 month, Steady 3, Scholar 6, Summit 12. Unused lesson credits return to **0** when that date passes. Classes you already booked are not cancelled. A teacher can add one 3-month extension after a parent video call if lessons remain.\n\n' +
              'You will see a countdown on **My Credits**, and we send in-app and email reminders **10 days**, **5 days**, and **2 days** before expiry.',
          },
        ],
      },
    ],
  };

  global.RemoedFaqData = RemoedFaqData;
})(typeof window !== 'undefined' ? window : globalThis);
