import { describe, expect, it } from "vitest";
import { asksToEndCall, asksToPauseCall, asksToStopSharing, saysOnlyGoodbye, speaksOfEndingCall, speaksOfPausingCall, speaksOfStoppingShare, withoutPauseWord } from "@/lib/call/end-request";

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

/** The same of a pause (TASK-4112): of this call, or with nothing named. */
const PAUSES: Record<string, string[]> = {
  en: ["Pause.", "Pause please", "Can you put the conversation on pause?", "Put the call on hold, please.", "Please pause the call.", "Hold on.", "Hold on a second.", "Wait a minute, please.", "One moment, please.", "Okay, let's take a short break.", "ClawBox, pause.", "Could you pause for a minute?", "Give me a minute.", "Can we pause the conversation for a moment?", "Hang on a sec", "Just a moment", "Just a minute.", "One second."],
  bg: ["Пауза.", "Може ли да сложиш разговора на пауза?", "Можеш ли да паузираш разговора?", "Изчакай малко.", "Изчакай ме малко, моля.", "Почакай една минута.", "Чакай малко", "Добре, направи пауза.", "Един момент, моля.", "Да направим една пауза.", "Сложи разговора на пауза, моля те.", "Паузирай разговора за малко", "Искам да направим кратка пауза", "Може ли пауза?", "Само секундичка", "Остави ме на изчакване", "Pauza.", "Izčekaj malo, molja.", "Iščakaj malo.", "Isčekaj malko, mola.", "Iščakaj malo, Mora.", "Iščakej malo, mora.", "Izčekaj malo, fora.", "Сложи, разговора на паузу."],
  de: ["Pause bitte.", "Mach mal Pause.", "Kannst du bitte kurz Pause machen?", "Kannst du das Gespräch pausieren?", "Warte kurz.", "Warte bitte einen Moment.", "Einen Moment bitte.", "Moment, bitte", "Pausiere den Anruf.", "Setz das Gespräch bitte auf Pause.", "Lass uns eine kurze Pause machen.", "Können wir das Gespräch kurz unterbrechen?", "Eine Sekunde"],
  es: ["Pausa.", "Haz una pausa, por favor.", "¿Puedes poner la conversación en pausa?", "Pon la llamada en pausa.", "Pausa la llamada.", "Espera un momento.", "Un momento, por favor.", "Dame un minuto", "Espera un poco"],
  fr: ["Pause, s'il te plaît.", "Peux-tu mettre la conversation en pause ?", "Mets l'appel en pause.", "Attends un peu.", "Un instant, s'il te plaît.", "Faisons une pause.", "Attendez une minute", "Mets en pause"],
  it: ["Pausa.", "Metti in pausa la chiamata.", "Puoi mettere in pausa la conversazione?", "Aspetta un attimo.", "Un momento, per favore.", "Facciamo una pausa.", "Aspetta un po'."],
  ja: ["一時停止。", "一時停止してください。", "通話を一時停止して。", "会話を一時停止できますか？", "ちょっと待って。", "ちょっと待ってください。", "少々お待ちください。", "少し待ってもらえますか？", "電話を保留にして。", "ポーズ。", "少し休憩しましょう", "パーズ", "1時停止してください。"],
  nl: ["Pauze.", "Kun je het gesprek pauzeren?", "Zet het gesprek op pauze.", "Wacht even.", "Wacht een momentje.", "Een momentje alsjeblieft.", "Laten we even pauze nemen.", "Zet het gesprek in de wacht", "Pauzeer het gesprek"],
  sv: ["Paus.", "Kan du pausa samtalet?", "Pausa samtalet, tack.", "Vänta lite.", "Vänta ett ögonblick.", "Ta en paus.", "Ett ögonblick, tack", "Lägg samtalet på paus"],
  zh: ["暂停。", "请暂停通话。", "把通话暂停一下。", "暂停一下", "等一下。", "稍等一下", "请稍等", "等我一下", "能不能把对话暂停一下？", "暫停通話", "請等一下", "我们先暂停一下吧"],
};

/** Only mentioned, refused, somebody else's, of something else, or more than the request. */
const NOT_PAUSES = [
  "Don't pause.", "Pause the music.", "What does pause mean?", "There was a long pause after the question.", "\"Pause\"", "He said: pause.", "The video is on pause.", "Wait.", "Stop.", "Wait a minute, that's not right.", "Tell me about the pause button.", "Take a break from the news and tell me the weather.", "When is the coffee break?", "Hold on to that thought.", "Put the washing machine on pause.", "After the pause, call John.", "Wait for the email from Ivan.",
  // How long something is to take.
  "One minute.", "A minute.", "A second.", "Една минута.", "Eine Minute.", "Un minuto.", "Une minute, s'il te plaît.", "Een minuutje.", "En stund.", "En minut.", "1分。", "一分钟。",
  "Не прави пауза.", "Паузата в срещата е в десет часа.", "Пусни музиката след паузата.", "Сложи музиката на пауза.", "Той каза пауза.", "Кога е обедната пауза?", "Колко е дълга паузата?", "Чакай.", "Изчакай имейла от Иван.", "Не слагай разговора на пауза.", "Искам да знам какво е пауза.",
  "Die Pause ist um zehn Uhr.", "Mach keine Pause.", "Wann ist die Mittagspause?", "Mach die Musik auf Pause.", "Pausiere die Musik.", "Moment mal.", "Er hat Pause gesagt.", "Warte auf die E-Mail.", "In der Pause habe ich Kaffee getrunken.",
  "音楽を一時停止して。", "会議の休憩は何時ですか？", "一時停止しないで。", "一時停止ボタンはどこですか？", "彼は待ってと言った。", "パス", "動画を一時停止してください。", "待って。",
  "La pausa es a las diez.", "No hagas una pausa.", "Pausa la música.", "La pause est à dix heures.", "Mets la musique en pause.", "Ne fais pas de pause.", "La pausa pranzo è a mezzogiorno.", "Metti in pausa la musica.", "De pauze is om tien uur.", "Pauzeer de muziek.", "Pausen är klockan tio.", "Pausa musiken.", "不要暂停。", "暂停音乐。", "暂停键在哪里？", "会议什么时候休息？",
];

describe("asksToPauseCall", () => {
  it.each(Object.entries(PAUSES))("hears the request in %s, and no end in it", (_language, said) => {
    for (const line of said) expect([asksToPauseCall(line), asksToEndCall(line)], line).toEqual([true, false]);
  });

  it("is not moved by a sentence that only mentions a pause, by a no, or by the pause of something else", () => {
    for (const line of [...NOT_PAUSES, ...Object.values(REQUESTS).flat()]) expect(asksToPauseCall(line), line).toBe(false);
  });
});

describe("speaksOfPausingCall", () => {
  it("hears a wish the voice alone answered, in a longer sentence too", () => {
    for (const line of ["Let's pause the call there, there is somebody at the door.", "Нека сложим разговора на пауза, че звънят.", "Pause, bitte. Es klingelt.", "請把通話暫停，有人來了。"]) expect(speaksOfPausingCall(line), line).toBe(true);
    for (const line of ["", "Hang on a second, that is wrong.", "Don't pause the call.", "Pause the music.", "The break is at ten.", "He said: pause.", "Той каза: пауза.", "Er sagte: Pause.", "彼は言った：一時停止。"]) expect(speaksOfPausingCall(line), line).toBe(false);
  });
});

describe("withoutPauseWord", () => {
  it("leaves nothing of an answer that only says that the call is paused", () => {
    for (const answer of [
      "Paused.", "**Paused.**", "Call paused — nothing is heard in it until you press Continue on the call.", "Paused. I'll be here when you press Continue.",
      "Done — the call is on hold. Press Continue whenever you're ready.", "Sure! Your call's on hold now. 👍", "Добре, разговорът е на пауза. Натисни „Продължи“, когато си готов.",
      "Alles klar, das Gespräch ist pausiert. Drücke auf Weiter, wenn du bereit bist.", "La llamada está en pausa. Pulsa Continuar cuando quieras.",
      "L’appel est en pause. Appuyez sur Continuer quand vous êtes prêt.", "La chiamata è in pausa. Premi Continua quando sei pronto.",
      "通話を一時停止しました。準備ができたら「続ける」を押してください。", "Het gesprek staat op pauze. Druk op Doorgaan als je klaar bent.",
      "Samtalet är pausat. Tryck på Fortsätt när du är redo.", "通话已暂停。准备好后请按继续。",
      // The app's own word for it, which the tool asks for.
      "На пауза.", "Pausiert.", "En pausa.", "En pause.", "In pausa.", "一時停止中", "Gepauzeerd.", "Pausat.", "已暂停。",
    ]) expect(withoutPauseWord(answer), answer).toBe("");
  });

  it("keeps whatever else is in it, and what is about another pause", () => {
    for (const [answer, kept] of [
      ["They open at ten."], ["Yes. The call is paused.", "Yes."], ["Paused. They open at ten.", "They open at ten."], ["The call is paused and they open at ten."],
      ["The backup is paused because the disk is full."], ["The call with John is on hold."], ["You can continue."], ["Okay."],
      ["Разговорът е на пауза. Отварят в десет.", "Отварят в десет."], ["Архивът е на пауза."], ["Das Gespräch ist pausiert. Sie öffnen um zehn.", "Sie öffnen um zehn."],
      ["通話を一時停止しました。十時に開きます。", "十時に開きます。"], ["バックアップは一時停止中です。"], ["会议已暂停。"],
      ["Of course! Got it. The call is paused. Your flight leaves at nine.", "Your flight leaves at nine."], ["Paused. Press Continue when you're ready. They open at ten.", "They open at ten."],
      // A pause as a thing is a break.
      ["Die Pause ist jetzt."], ["Jetzt ist die Pause."], ["Der Anruf ist pausiert. Die Pause ist jetzt.", "Die Pause ist jetzt."], ["Der Anruf ist pausiert, die Pause ist jetzt."],
      ["The pause is now."], ["Пауза е сега."], ["La pausa es ahora."], ["La pause est maintenant."], ["La pausa è adesso."], ["De pauze is nu."], ["Paus är nu."], ["一時停止は今です。"],
      // Paused, but who or what?
      ["Nothing is paused."], ["You are on hold."], ["Je suis en pause."], ["On hold."], ["I checked the print job. Paused."], ["The call is paused, it's on now."],
    ]) expect(withoutPauseWord(answer), answer).toBe(kept ?? answer);
  });
});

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

describe("the end of a shared screen (TASK-4113)", () => {
  it("is heard in every language of the interface, and is no end or pause of the call", () => {
    for (const line of [
      "Stop sharing.", "Stop sharing my screen, please.", "Okay, stop the screen sharing now.", "Can you stop sharing my screen?",
      "Turn off screen sharing.", "Please stop screen sharing", "Stop looking at my screen.", "Don't share my screen anymore.", "Спри споделянето.",
      "Спри споделянето на екрана.", "Спри да споделяш екрана.", "Моля, спри да споделяш екрана ми.", "Искам да спра споделянето.",
      "Изключи споделянето на екрана, моля.", "Край на споделянето.", "Можеш ли да спреш споделянето?", "Прекрати споделянето на екрана.",
      "Не споделяй повече екрана.", "Hör auf, meinen Bildschirm zu teilen.", "Beende die Bildschirmfreigabe.", "Teilen beenden.",
      "Bitte die Freigabe beenden.", "Stopp das Teilen.", "Kannst du die Bildschirmfreigabe beenden?", "Deja de compartir la pantalla.",
      "Deja de compartir.", "Quiero dejar de compartir mi pantalla.", "Arrête le partage d'écran.", "Arrête de partager mon écran, s'il te plaît.",
      "Stop le partage.", "Smetti di condividere lo schermo.", "Interrompi la condivisione dello schermo.", "Basta condividere.", "画面の共有を停止して。",
      "画面共有をやめてください。", "共有を終了", "Stop met delen.", "Stop met het delen van mijn scherm.", "Beëindig het schermdelen", "Sluta dela skärmen.",
      "Avsluta skärmdelningen, tack.", "停止共享屏幕。", "别再共享屏幕了", "关闭屏幕共享吧", "結束螢幕分享",
    ]) {
      expect(asksToStopSharing(line), line).toBe(true);
      expect(asksToEndCall(line) || asksToPauseCall(line), line).toBe(false);
    }
  });

  it("is not heard in anything near it", () => {
    for (const line of [
      "How do I stop sharing this document?", "The mail says: stop sharing.", "Share my screen.", "Start sharing.", "Don't stop sharing.",
      "Can you see my screen?", "Stop.", "Stop sharing the document with Peter.", "Споделям екрана си.", "Сподели екрана.",
      "Как да спра споделянето на документа?", "Не спирай споделянето.", "Спри.", "Спри музиката.", "Teile meinen Bildschirm.",
      "Comparte mi pantalla.", "Partage mon écran.", "Condividi lo schermo.", "画面を共有して", "Deel mijn scherm.", "Dela skärmen.", "共享屏幕",
      "Hör nicht auf zu teilen.", "不要停止共享", "They stopped sharing last week.", "屏幕共享停止了吗？", "螢幕分享停了嗎？",
    ]) expect(asksToStopSharing(line), line).toBe(false);
  });

  // On a real box the assistant only promised not to look, and the screen stayed shared.
  it("is heard in the wish that the screen is not seen any more, and in nothing near that", () => {
    for (const line of [
      "From now on I would rather that you do not see my display.", "From now on, I would rather that you do not see my display.", "I'd rather you didn't see my screen.",
      "I don't want you to see my screen anymore.", "Please don't look at my screen.", "Stop watching my screen, please.", "Okay. I no longer want you to see my screen.",
      "Не искам повече да виждаш екрана ми.", "Предпочитам да не виждаш екрана ми.", "Не гледай повече екрана ми.", "Ich möchte nicht mehr, dass du meinen Bildschirm siehst.",
      "Schau meinen Bildschirm bitte nicht mehr an.", "No quiero que veas mi pantalla.", "Prefiero que no veas mi pantalla.", "Je ne veux plus que tu voies mon écran.",
      "Ne regarde plus mon écran.", "Non voglio più che tu veda il mio schermo.", "Preferirei che non vedessi il mio schermo.", "Ik wil niet meer dat je mijn scherm ziet.",
      "Kijk niet meer naar mijn scherm.", "Jag vill inte att du ser min skärm längre.", "Titta inte på min skärm.", "もう画面を見ないでください。", "私の画面を見てほしくない。",
      "不要再看我的屏幕了。", "我不想让你看到我的屏幕。",
      "I don't want to share my screen.", "I don’t want to share my screen anymore.", "Не искам да споделям екрана.", "Не искам повече да споделям екрана си.", "Ich möchte meinen Bildschirm nicht mehr teilen.",
      "Ya no quiero compartir mi pantalla.", "Je ne veux plus partager mon écran.", "Non voglio più condividere lo schermo.", "Ik wil mijn scherm niet meer delen.",
      "Jag vill inte dela min skärm.", "もう画面を共有したくないです。", "我不想再共享屏幕了。",
    ]) {
      expect(asksToStopSharing(line), line).toBe(true);
      expect(asksToEndCall(line) || asksToPauseCall(line), line).toBe(false);
    }
    for (const line of [
      "You do not see my screen.", "Don't you see my screen?", "Why don't you look at my screen?", "I would rather that you see my display.", "I want you to look at my screen.",
      "I want to share my screen.", "I don't want to share my screen name.", "Искам да споделям екрана.", "Don't look at my screen saver.", "I don't want you to see my screen name.", "He said: don't look at my screen.", "I don't want you to stop looking at my screen.",
      "Виждаш ли екрана ми?", "Искам да виждаш екрана ми.", "Не виждаш ли екрана ми?", "Prefiero que veas mi pantalla.", "Siehst du meinen Bildschirm nicht?",
      "Tu ne vois pas mon écran ?", "Voglio che tu veda il mio schermo.", "Zie je mijn scherm niet?", "Ser du inte min skärm?", "画面を見て。", "画面が見えないですか？", "看我的屏幕。", "你看不到我的屏幕吗？",
    ]) expect(asksToStopSharing(line), line).toBe(false);
  });

  it("is noticed in other words too, and a wish to share is not", () => {
    for (const line of ["You can stop having a look at what I share now.", "I think I no longer want to share this.", "Ich möchte das nicht mehr teilen.", "I don’t want to share it with you.", "Не искам да споделям това.", "Ya no quiero compartir esto.", "Ik wil dit niet meer delen.", "Jag vill inte dela det här.", "Can we stop the screenshare?"]) expect(speaksOfStoppingShare(line), line).toBe(true);
    for (const line of ["Share my screen.", "Сподели екрана ми.", "画面を共有して。", "What does it say about sharing?", "Stop.", "There is no delay.", "I don't want to delay this.", "Do not open the compartment.", "The shareholders do not agree."]) expect(speaksOfStoppingShare(line), line).toBe(false);
  });
});
