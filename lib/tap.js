'use strict';

/**
 * The three canonical Teaching Analysis Poll (TAP) questions. These are
 * methodologically fixed and are always appended after a question set's
 * configured questions (R4/R6). Each maps to a dedicated, TAP-theory-grounded
 * LLM prompt key (see config/prompts.yaml).
 *
 * The question IDs and prompt keys are identical across languages — only the
 * student-facing wording differs. A question set selects the language via its
 * `lang` field (see lib/config.js); the appended TAP questions follow suit.
 */
const TAP_TEXT = Object.freeze({
  de: Object.freeze({
    tap_lernfoerderlich: 'Was empfinden Sie in dieser Lehrveranstaltung als lernförderlich?',
    tap_erschwert: 'Was erschwert Ihr Lernen in dieser Lehrveranstaltung?',
    tap_verbesserung: 'Welche konkreten Verbesserungsvorschläge haben Sie?',
  }),
  en: Object.freeze({
    tap_lernfoerderlich: 'What do you find helpful for your learning in this course?',
    tap_erschwert: 'What makes your learning in this course more difficult?',
    tap_verbesserung: 'What specific suggestions for improvement do you have?',
  }),
});

const TAP_META = Object.freeze([
  Object.freeze({ id: 'tap_lernfoerderlich', promptKey: 'tap_lernfoerderlich' }),
  Object.freeze({ id: 'tap_erschwert', promptKey: 'tap_erschwert' }),
  Object.freeze({ id: 'tap_verbesserung', promptKey: 'tap_verbesserung' }),
]);

/** The three fixed TAP questions in the given language ('de' by default). */
function tapQuestions(lang) {
  const text = TAP_TEXT[lang] || TAP_TEXT.de;
  return TAP_META.map((q) => ({
    id: q.id,
    type: 'freeform',
    tap: true,
    promptKey: q.promptKey,
    text: text[q.id],
  }));
}

const TAP_IDS = TAP_META.map((q) => q.id);
// Backward-compatible German default (kept for existing importers).
const TAP_QUESTIONS = tapQuestions('de');

module.exports = { TAP_QUESTIONS, TAP_IDS, TAP_TEXT, tapQuestions };
