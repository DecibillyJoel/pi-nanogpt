import { test } from "node:test";
import assert from "node:assert/strict";
import {
  choiceQuestion,
  noulQuestion,
  questionNames,
  rawAnswers,
  readAnswers,
  scoreQuestion,
} from "../extensions/nanogpt-tools/decisions.ts";

// The fixtures below are the live responses recorded from
// POST https://nano-gpt.com/api/v1/decisions on 2026-12-01.

const CHOICE_RESPONSE = {
  id: "decision_f9290a4e-40e2-4445-8dc8-f4615deff10b",
  model: "~typesafe/jev-latest",
  answers: {
    colour: {
      type: "choice",
      choice: "blue",
      confidence: 0.26,
      probabilities: { red: 0.37, blue: 0.63 },
    },
  },
  usage: { input_tokens: 307, output_tokens: 31, estimated_cost: 0.000012894 },
};

const SCORE_RESPONSE = {
  id: "decision_56edd593-ac44-4054-91ff-1adf833c238a",
  model: "~typesafe/jev-latest",
  answers: {
    quality: {
      type: "score",
      score: 0.67,
      confidence: 0.33,
      probabilities: { "0": 0.6, "1": 0.17, "2": 0.19, "3": 0.04 },
      legend: { "0": "Poor", "1": "Fair", "2": "Good", "3": "Excellent" },
    },
  },
  usage: { input_tokens: 309, output_tokens: 17, estimated_cost: 0.000012978 },
};

const NOUL_RESPONSE = {
  id: "decision_07f1194a-230f-482d-a2bd-691ccc25d9f1",
  model: "~typesafe/jev-latest",
  answers: { sky: { type: "noul", noul: 0.94 } },
  usage: { input_tokens: 302, output_tokens: 20, estimated_cost: 0.000012684 },
};

test("readAnswers reads the chosen label of a choice answer", () => {
  assert.deepEqual(readAnswers(CHOICE_RESPONSE, ["colour"]), { colour: "blue" });
});

test("readAnswers falls back to the confidence when a choice has no label", () => {
  const response = { answers: { colour: { type: "choice", confidence: 0.26 } } };
  assert.deepEqual(readAnswers(response, ["colour"]), { colour: 0.26 });
});

test("readAnswers reads the value of a score answer", () => {
  assert.deepEqual(readAnswers(SCORE_RESPONSE, ["quality"]), { quality: 0.67 });
});

test("rawAnswers returns the chosen label and probabilities of a choice answer", () => {
  assert.deepEqual(rawAnswers(CHOICE_RESPONSE), {
    colour: {
      type: "choice",
      choice: "blue",
      confidence: 0.26,
      probabilities: { red: 0.37, blue: 0.63 },
    },
  });
});

test("rawAnswers returns an empty map when the response has no answers", () => {
  assert.deepEqual(rawAnswers({}), {});
  assert.deepEqual(rawAnswers(null), {});
});

test("readAnswers reads the probability of a noul answer", () => {
  assert.deepEqual(readAnswers(NOUL_RESPONSE, ["sky"]), { sky: 0.94 });
});

test("readAnswers returns one value per named question", () => {
  const response = { answers: { ...NOUL_RESPONSE.answers, ...SCORE_RESPONSE.answers } };
  assert.deepEqual(readAnswers(response, ["sky", "quality"]), { sky: 0.94, quality: 0.67 });
});

test("readAnswers throws when a question is missing", () => {
  assert.throws(() => readAnswers({ answers: {} }, ["colour"]), /missing answer: colour/);
});

test("readAnswers ignores a confidence when the answer has no type", () => {
  assert.throws(
    () => readAnswers({ answers: { colour: { confidence: 0.26 } } }, ["colour"]),
    /missing answer: colour/,
  );
});

test("readAnswers ignores a confidence when the answer type is unknown", () => {
  assert.throws(
    () => readAnswers({ answers: { colour: { type: "rank", confidence: 0.26 } } }, ["colour"]),
    /missing answer: colour/,
  );
});

test("questionNames returns the names of a non-empty question map", () => {
  assert.deepEqual(questionNames({ colour: {}, clear: {} }), ["colour", "clear"]);
});

test("questionNames throws when no question is given", () => {
  assert.throws(() => questionNames({}), /at least one named question/);
  assert.throws(() => questionNames(undefined), /at least one named question/);
});

test("readAnswers throws when the answer holds no value", () => {
  assert.throws(() => readAnswers({ answers: { colour: { type: "choice" } } }, ["colour"]), /missing answer: colour/);
});

test("readAnswers throws when the response has no answers", () => {
  assert.throws(() => readAnswers({}, ["colour"]), /missing answer: colour/);
});

test("choiceQuestion builds the choice shape", () => {
  assert.deepEqual(choiceQuestion("Pick one.", { red: "Warm", blue: "Cool" }), {
    type: "choice",
    instructions: "Pick one.",
    criteria: { red: "Warm", blue: "Cool" },
  });
});

test("scoreQuestion builds the score shape", () => {
  assert.deepEqual(scoreQuestion("Rate it.", ["Poor", "Fair", "Good", "Excellent"]), {
    type: "score",
    instructions: "Rate it.",
    criteria: ["Poor", "Fair", "Good", "Excellent"],
  });
});

test("noulQuestion builds the noul shape", () => {
  assert.deepEqual(noulQuestion("Answer yes or no.", { true: "Clear sky", false: "Overcast sky" }), {
    type: "noul",
    instructions: "Answer yes or no.",
    criteria: { true: "Clear sky", false: "Overcast sky" },
  });
});

test("noulQuestion omits absent criteria", () => {
  assert.deepEqual(noulQuestion("Answer yes or no."), { type: "noul", instructions: "Answer yes or no." });
});
