import { describe, expect, it } from "vitest";
import { asksToEndCall, saysOnlyGoodbye, speaksOfEndingCall } from "@/lib/call/end-request";

/** "Close the call" in the owner's finished sentence: the request itself, in every language of the interface, and nothing near it. */

const REQUESTS: Record<string, string[]> = {
  en: ["Close the call.", "End the call", "Hang up.", "Okay, thank you. Hang up now, please.", "Can you please close the call?", "Close the call. Close the call!", "No, close the call.", "You can hang up now", "ClawBox, end this call", "Please end the call, bye.", "I'd like to end the call.", "Close the phone.", "Close this conversation.", "Okay, can you please end the conversation?"],
  bg: ["Затвори разговора.", "Приключи разговора, моля.", "Добре, благодаря. Затвори телефона.", "Можеш ли да затвориш разговора?", "Прекъсни обаждането", "Искам да приключим разговора.", "Край на разговора.", "Не, затвори разговора.", "Хайде, чао, затваряй телефона"],
  de: ["Leg bitte auf.", "Beende den Anruf.", "Kannst du bitte das Gespräch beenden?", "Danke, auflegen bitte.", "Anruf beenden.", "Beende bitte die Unterhaltung."],
  es: ["Cuelga.", "Termina la llamada, por favor.", "¿Puedes colgar el teléfono?", "Gracias. Finaliza la llamada.", "Termina esta conversación."],
  fr: ["Raccroche.", "Termine l’appel, s'il te plaît.", "Peux-tu raccrocher ?", "Merci, mets fin à l'appel.", "Termine cette conversation."],
  it: ["Riattacca.", "Chiudi la chiamata, per favore.", "Puoi terminare la chiamata?", "Grazie. Ciao. Chiudi la telefonata.", "Chiudi questa conversazione."],
  ja: ["電話を切ってください。", "通話を終了して", "ありがとう。電話を切って。", "この会話を終了してください。"],
  nl: ["Hang op.", "Beëindig het gesprek, alsjeblieft.", "Kun je nu ophangen?", "Dank je wel. Sluit het gesprek."],
  sv: ["Lägg på.", "Avsluta samtalet, tack.", "Kan du avsluta samtalet?"],
  zh: ["挂断电话。", "请结束通话", "好的，谢谢。挂电话吧。", "把电话挂了吧", "請掛斷電話", "结束这次对话吧。"],
};

/** Verbs of a request that the lines above leave out. */
const MORE: Record<string, string[]> = {
  en: ["Drop the call.", "Cut the call."],
  es: ["Finaliza ya la llamada.", "Acaba la llamada.", "Corta la llamada."],
  fr: ["Finis l'appel.", "Mets fin à cet appel.", "Coupe l'appel."],
  it: ["Finisci la chiamata.", "Interrompi la chiamata.", "Riaggancia."],
};

const NOT_REQUESTS = [
  // A goodbye, to anyone.
  "Bye.", "Goodbye!", "Okay, thank you, bye.", "Чао.", "Довиждане, мамо.", "Tschüss.", "Hasta luego.", "再见。", "さようなら。",
  // A pause, or silence written down.
  "", "…", "Wait a moment.", "Чакай малко.", "Stop.", "Close it.", "Затвори.",
  // The opposite, and a question about it.
  "Don't end the call.", "Do not hang up", "Не затваряй разговора.", "Не затваряй телефона", "No cuelgue.", "Leg nicht auf.", "Ne raccroche pas.", "電話を切らないで。", "不要挂断电话。",
  "Did you end the call?", "Why did you hang up?", "Should I hang up?", "Как да затворя разговора?",
  // Somebody else's words, or about another call.
  "The mail says: hang up.", "The page says close the call.", "He told me. Hang up.", "Пише: затвори разговора.", "When I say hang up, wait.",
  "\"Hang up.\"", "„Затвори разговора.“", "« Raccroche »", "「電話を切って」",
  "End the call with John.", "Don't close this conversation.", "Close the conversation with John.", "Close the call centre ticket.", "Hang up the picture.", "Close call!", "Wow. That was a close call.", "OK, close call.", "Затвори разговора с Иван утре.", "And then hang up.",
  // More than the request: the assistant's to answer.
  "Close the call and open the browser.", "Read me the mail and hang up.", "Close the window.", "Затвори прозореца.",
];

describe("asksToEndCall", () => {
  it.each(Object.entries(REQUESTS))("hears the request in %s", (_language, said) => {
    for (const line of said) expect(asksToEndCall(line), line).toBe(true);
  });

  it("is not moved by a goodbye, a pause, the opposite, a quotation or a longer order", () => {
    for (const line of NOT_REQUESTS) expect(asksToEndCall(line), line).toBe(false);
  });

  it("answers at once on a long and repetitive line", () => {
    const from = performance.now();
    for (const word of ["bye ", "ok ", "thank you ", "好好的好了", "моля те "]) asksToEndCall(`${word.repeat(400).slice(0, 150)}x`);
    // A rule that tries every way through the line takes minutes; a slow machine does not.
    expect(performance.now() - from).toBeLessThan(5_000);
  });
});

describe("speaksOfEndingCall", () => {
  it("hears the end of the call in any wording and language", () => {
    for (const line of [...Object.values(REQUESTS).flat(), ...Object.values(MORE).flat(), "We are done here, you may go ahead and disconnect us.", "Tschüss, trenn die Verbindung.", "Adiós, corta la comunicación.", "Doei, verbreek de verbinding.", "Koppla ner samtalet."]) {
      expect(speaksOfEndingCall(line), line).toBe(true);
    }
  });

  it("hears it beside a sentence with a no about something else", () => {
    for (const line of ["I don't need anything else. You can disconnect us now.", "No, I don't need anything else, please hang up.", "Не ми трябва друго, затвори разговора."]) expect(speaksOfEndingCall(line), line).toBe(true);
    for (const line of ["I need nothing else. Don't end the call.", "Close the window, not the call."]) expect(speaksOfEndingCall(line), line).toBe(false);
  });

  it("keeps a \"not\" with what follows words put in between, in one sentence", () => {
    for (const line of ["Do not, please, end the call.", "Don't, under any circumstances, hang up.", "Недей, моля те, да затваряш телефона.", "Bitte nicht, wirklich, auflegen."]) expect(speaksOfEndingCall(line), line).toBe(false);
    for (const line of ["I'd rather not. End the call.", "No, please, end the call.", "Не, моля, затвори разговора.", "Hang up, why not."]) expect(speaksOfEndingCall(line), line).toBe(true);
  });

  it("does not take a no for it, in any language", () => {
    for (const line of ["No, don't end the call.", "Do not hang up.", "Не затваряй разговора.", "Leg nicht auf.", "No cuelgue.", "Ne raccroche pas.", "Non riattaccare.", "Hang niet op.", "Lägg inte på.", "電話を切らないで。", "不要挂断电话。"]) {
      expect(speaksOfEndingCall(line), line).toBe(false);
    }
  });

  it("does not take the end of something else for it", () => {
    for (const line of ["", "Close the window, please.", "Stop the music.", "Finish the report.", "Затвори прозореца.", "Schließ das Fenster.", "Leg das Buch auf den Tisch.", "Close the window for us.", "Stäng dörren på vinden.", "Cierra la ventana.", "Ferme la fenêtre.", "Chiudi la finestra.", "Sluit het raam.", "Stäng fönstret.", "关闭窗户。", "Thanks.", "Bye, mum!", "Hang on a second."]) {
      expect(speaksOfEndingCall(line), line).toBe(false);
    }
  });
});

describe("saysOnlyGoodbye", () => {
  it("is not moved by a \"hang on\" beside the goodbye", () => {
    for (const line of ["Hang on. Bye, Mum!", "Hang on a second, bye bye!"]) expect(saysOnlyGoodbye(line), line).toBe(true);
    expect(saysOnlyGoodbye("Hang up, bye!")).toBe(false);
  });

  it("hears a goodbye without a word about ending anything, in every language", () => {
    for (const line of [
      "OK, Mum, bye-bye, see you tomorrow.", "Чао, мамо, до утре!", "Tschüss Mama, bis morgen.", "Adiós, mamá.", "Au revoir maman, à demain.",
      "Ciao mamma, a domani.", "Doei mam, tot morgen.", "Hej då, mamma.", "じゃあね、また明日。", "妈妈再见，明天见。",
    ]) expect(saysOnlyGoodbye(line), line).toBe(true);
  });

  it("is not a request with a goodbye beside it, in any language", () => {
    const goodbye: Record<string, string> = { en: "bye", bg: "чао", de: "tschüss", es: "adiós", fr: "au revoir", it: "ciao", ja: "さようなら", nl: "doei", sv: "hej då", zh: "再见" };
    for (const [language, said] of Object.entries(REQUESTS)) {
      for (const line of [...said, ...(MORE[language] ?? [])]) expect(saysOnlyGoodbye(`${line} ${goodbye[language]}`), line).toBe(false);
    }
  });

  it("leaves everything else to the assistant", () => {
    for (const line of [
      "", "Yes, please.", "We are done here, you may go ahead and disconnect us.", "Finish this call, goodbye.", "Чао, прекъсни връзката.", "Tschüss, trenn die Verbindung.",
      "Adiós, corta la comunicación.", "Au revoir, coupe la communication.", "Ciao, chiudi pure.", "Doei, verbreek de verbinding.", "Hej då, koppla ner.",
      "さようなら、通話を終わりにして。", "再见，结束吧。", "What does goodbyes mean?",
    ]) expect(saysOnlyGoodbye(line), line).toBe(false);
  });
});
