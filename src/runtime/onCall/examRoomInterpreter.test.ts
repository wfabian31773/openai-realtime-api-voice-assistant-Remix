/**
 * The same interpreter, joined to an exam room's Teams meeting by the virtual
 * scribe (Wayne, 2026-12-17). Same agent, different place: only the setting
 * words change. Synthetic words only.
 */
import { describe, expect, it } from "vitest";
import { EXAM_ROOM_OPENING, EYE_CARE_TERMS, interpreterInstructions } from "./interpreter";

describe("the exam room interpreter", () => {
  const room = interpreterInstructions("exam_room");

  it("knows the doctor and patient share a room and a scribe writes the note from its English", () => {
    expect(room).toMatch(/exam room/);
    expect(room).toMatch(/same room/);
    expect(room).toMatch(/scribe/);
  });


  it("keeps interpreting when the doctor asks for a person, so the exam never stops", () => {
    expect(room).toMatch(/asks for a human interpreter/);
    expect(room).toMatch(/keep interpreting until one joins/);
  });

  it("opens with only a cue it is on the line: no talk of AI, no offer of a person", () => {
    expect(EXAM_ROOM_OPENING).toMatch(/Intérprete/);
    expect(EXAM_ROOM_OPENING).toMatch(/Interpreter/);
    expect(EXAM_ROOM_OPENING).not.toMatch(/\bAI\b|artificial|persona|person/i);
  });

  it("keeps every guardrail of the phone interpreter", () => {
    for (const rule of [/no medical advice/, /never end the call/, /Never guess/, /Stay silent between turns/, /never pretend to be a person/]) {
      expect(room).toMatch(rule);
    }
  });
});

describe("eye-care words reach both interpreters", () => {
  it("lists each pair in the phone and the exam room instructions", () => {
    for (const p of [interpreterInstructions(), interpreterInstructions("exam_room")]) {
      expect(p).toMatch(/## Eye-care words/);
      expect(p).toMatch(/Never swap right and left/);
      for (const [en, es] of EYE_CARE_TERMS) expect(p).toContain(`- ${en} = ${es}`);
    }
  });

  it("covers the words a misheard instruction would hurt most", () => {
    const en = EYE_CARE_TERMS.map(([e]) => e).join(" | ");
    for (const w of ["eye drops", "dilat", "eye pressure", "floaters", "right eye", "left eye", "lens implant"]) {
      expect(en).toContain(w);
    }
  });

  it("keeps the phone interpreter about a phone call, with no exam room or scribe", () => {
    const phone = interpreterInstructions();
    expect(phone).toMatch(/live phone call/);
    expect(phone).not.toMatch(/exam room|scribe/);
  });
});

describe("any language it hears, never only Spanish (Wayne, 2026-12-17)", () => {
  for (const setting of ["phone", "exam_room"] as const) {
    const p = interpreterInstructions(setting);
    it(`${setting}: any language into English, English into the patient's own language`, () => {
      expect(p).toMatch(/any language other than English, say it in English/);
      expect(p).toMatch(/English, say it in the patient's language/);
      expect(p).toMatch(/language the patient last spoke/);
      expect(p).toMatch(/never ask which language/);
      expect(p).toMatch(/Tagalog/);
      expect(p).toMatch(/Mandarin/);
      expect(p).toMatch(/any other/);
    });
    it(`${setting}: Spanish is only the starting guess, never the limit`, () => {
      expect(p).not.toMatch(/patient, who speaks Spanish/);
      expect(p).not.toMatch(/When you hear Spanish, say it in English/);
      expect(p).toMatch(/switch as soon as the patient speaks another language/);
      expect(p).toMatch(/other language, use that language's standard medical word/);
    });
  }
});
