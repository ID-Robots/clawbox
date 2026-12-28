/**
 * "Close the call", heard by the page itself in the owner's finished sentence,
 * so the call ends in a moment and not after an agent's turn.
 *
 * STRICT ON PURPOSE. The whole of what was said has to be the request, with
 * nothing around it but courtesies ("okay, thank you, hang up please"). A bare
 * goodbye is none, neither is a sentence that only mentions one ("the mail says
 * hang up", "don't end the call", "end the call with John"). Whatever is said
 * any other way goes to the assistant, which has the `call_end` tool for it.
 *
 * One entry per language of the interface, tried all together: people do not
 * speak the language their screen is in.
 */

interface Phrases {
  /** Said around a request, or as a sentence of its own beside one. Never enough alone. */
  polite: string;
  request: string;
}

const PHRASES: readonly Phrases[] = [
  { // English
    polite: "ok|okay|alright|all right|right|so|well|yes|yeah|now|please|hey|hi|thanks|thank you|thanks a lot|thank you very much|great|good|perfect|bye|goodbye|good night|see you|see you later|that's all|that is all|that's it|we're done|i'm done|for me|immediately",
    request: "(?:(?:can|could|will|would) you (?:please |now |just )*|you can (?:please |now |just )*|i want (?:you )?to |i(?:'d| would) like (?:you )?to |let's |go ahead and )?(?:(?:(?:end|finish|stop|terminate|disconnect|drop|cut|hang up) (?:(?:the|this|our|my) )?|close (?:the|this|our|my) )(?:(?:(?:phone|voice) )?call|conversation)|(?:close|hang up) the phone|hang up)",
  },
  { // Bulgarian
    polite: "добре|окей|ок|ясно|да|хайде|айде|е|ами|така|моля|моля те|моля ви|благодаря|благодаря ти|благодаря ви|мерси|супер|чудесно|чао|довиждане|лека нощ|сега|веднага|вече|това е|това беше|това е всичко|това беше всичко|готово|готови сме",
    request: "(?:(?:можеш ли|може ли|можете ли|искам|бих искал|бих искала|нека) (?:моля )?(?:да )?|можеш да |можете да )?(?:(?:затвори|затворете|затваряй|затвориш|затворите|затворим|затваряме|приключи|приключете|приключвай|приключиш|приключите|приключим|приключваме|прекрати|прекратете|прекратиш|прекратите|прекратим|прекъсни|прекъснете|прекъснеш|прекъснете|прекъснем|спри|спрете|спреш|спрем|край на|сложи край на) (?:(?:този|тоя|това|текущия|текущото) )?(?:разговор|разговора|разговорът|обаждане|обаждането|повикване|повикването)|(?:затвори|затворете|затваряй|затвориш|затворите) (?:телефона|слушалката))",
  },
  { // German
    polite: "ok|okay|gut|also|ja|jetzt|sofort|bitte|danke|danke schön|vielen dank|super|prima|perfekt|tschüss|tschüs|auf wiederhören|auf wiedersehen|gute nacht|das war's|das war alles|das ist alles|mal",
    request: "leg(?:e|en sie)? (?:bitte |jetzt |mal )*auf|auflegen|(?:kannst du|könntest du|können sie|könnten sie|du kannst|sie können|ich möchte|ich will|lass uns) (?:bitte |jetzt )*(?:auflegen|(?:den anruf|das gespräch|das telefonat|die unterhaltung) (?:bitte |jetzt )*(?:beenden|schließen))|(?:beende|beenden sie|schließe|schließ|schließen sie|stoppe|stopp) (?:bitte |jetzt )*(?:den|diesen|das|dieses|die|diese) (?:anruf|gespräch|telefonat|unterhaltung)|(?:den |das |die )?(?:anruf|gespräch|telefonat|unterhaltung) (?:bitte |jetzt )*beenden",
  },
  { // Spanish
    polite: "ok|okay|vale|bien|bueno|muy bien|sí|ya|ahora|ahora mismo|por favor|gracias|muchas gracias|perfecto|adiós|chao|chau|hasta luego|buenas noches|eso es todo|es todo",
    request: "(?:puedes |podrías |puede |podría |quiero |quisiera |vamos a )?(?:cuelga|cuelgue|colgar|(?:cuelga|cuelgue|colgar|termina|termine|terminar|finaliza|finalice|finalizar|acaba|acabe|acabar|corta|corte|cortar|cierra|cierre|cerrar) (?:la|esta) (?:llamada|conversación)|(?:cuelga|cuelgue|colgar) el teléfono)",
  },
  { // French
    polite: "ok|okay|bon|bien|très bien|d'accord|oui|alors|maintenant|tout de suite|s'il te plaît|s'il vous plaît|stp|merci|merci beaucoup|parfait|super|au revoir|salut|bonne nuit|à bientôt|c'est tout|c'est bon",
    request: "(?:(?:peux tu|tu peux|pouvez vous|vous pouvez|pourrais tu|pourriez vous|je veux|je voudrais|j'aimerais|on peut) )?(?:raccroche|raccrochez|raccrocher|(?:raccroche|raccrochez|raccrocher) le téléphone|(?:termine|terminez|terminer|finis|finissez|finir|arrête|arrêtez|arrêter|coupe|coupez|couper|ferme|fermez|fermer|mets fin à|mettez fin à|mettre fin à) (?:l'appel|cet appel|la conversation|cette conversation))",
  },
  { // Italian
    polite: "ok|okay|va bene|bene|sì|allora|adesso|ora|subito|per favore|per piacere|grazie|grazie mille|perfetto|ciao|arrivederci|buonanotte|buona notte|è tutto|questo è tutto|basta così",
    request: "(?:(?:puoi|potresti|può|potrebbe|voglio|vorrei) )?(?:riattacca|riattacchi|riattaccare|riaggancia|riagganci|riagganciare|(?:chiudi|chiuda|chiudere|termina|termini|terminare|finisci|finire|interrompi|interrompa|interrompere) (?:la|questa) (?:chiamata|telefonata|conversazione))",
  },
  { // Japanese, without its spaces
    polite: "ok|はい|うん|じゃあ|じゃ|では|それでは|それじゃ|もう|今すぐ|お願いします|お願い|ありがとう|ありがとうございます|ありがとうございました|さようなら|バイバイ|またね|おやすみ|おやすみなさい|以上です",
    request: "(?:この)?(?:電話|通話|会話)を?(?:切って|切る|終了して|終了|終えて|終わらせて|終わりにして)(?:ください|下さい|くれる|くれ|もらえますか|くれますか|いいよ)?",
  },
  { // Dutch
    polite: "ok|oké|okay|goed|prima|ja|nu|meteen|alsjeblieft|alstublieft|graag|dank je|dank je wel|bedankt|dank u|perfect|dag|doei|tot ziens|tot straks|welterusten|dat was het|dat was alles|dat is alles",
    request: "hang (?:nu |maar |alsjeblieft )*op|ophangen|hang de telefoon op|(?:kun je|kan je|kunt u|je kunt|je mag|u kunt|ik wil) (?:nu |alsjeblieft )*(?:ophangen|(?:het gesprek|de oproep|dit gesprek) (?:nu )?(?:beëindigen|sluiten|stoppen))|(?:beëindig|sluit|stop|verbreek) (?:nu )?(?:het|dit|de|deze) (?:gesprek|telefoongesprek|oproep)|(?:gesprek|oproep) beëindigen",
  },
  { // Swedish
    polite: "ok|okej|bra|ja|nu|genast|snälla|tack|tack så mycket|perfekt|hej då|hejdå|adjö|god natt|vi ses|det var allt|det är allt|är du snäll",
    request: "(?:(?:kan du|kan ni|du kan|du får|jag vill) (?:nu |snälla )*)?(?:lägg på|lägga på|lägg på luren|lägga på luren|(?:avsluta|avbryt|avbryta|stäng|stänga) (?:samtalet|det här samtalet))",
  },
  { // Chinese, simplified and traditional
    polite: "ok|好|好的|好了|行|可以了|嗯|那|现在|現在|马上|馬上|请|請|谢谢|謝謝|谢谢你|謝謝你|再见|再見|拜拜|晚安|就这样|就這樣|没事了|沒事了",
    request: "(?:请|請|你可以|可以|帮我|幫我|我想|我要)?(?:(?:挂断|掛斷|结束|結束|关闭|關閉)(?:这个|這個|这次|這次)?(?:电话|電話|通话|通話|对话|對話)|挂断|掛斷|挂电话|掛電話|把(?:电话|電話)(?:挂了|掛了|挂断|掛斷|挂掉|掛掉))(?:吧|了吧)?",
  },
];

/** Longer than any request with its courtesies. */
const MAX_CHARS = 160;

/** Japanese and Chinese are matched without their spaces. */
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const RULES = PHRASES.map(({ polite, request }) => {
  const gap = CJK_RE.test(request) ? "" : " ";
  return {
    request: new RegExp(`^(?:(?:${polite})${gap})*(?:${request})(?:${gap}(?:${polite}))*$`, "u"),
    polite: new RegExp(`^(?:${polite})(?:${gap}(?:${polite}))*$`, "u"),
  };
});
const QUOTED_RE = /["“”„«»「」『』《》]/u;
/** "No, hang up": the answer to "anything else?". Only with its comma: without one it is Bulgarian or Spanish for "don't". */
const LEADING_NO_RE = /^\s*(?:no|nope|не|nein|non|nee|nej|いいえ|不)\s*[,.!、，。]\s*/u;

/** One sentence without its case, punctuation and, in Japanese and Chinese, spaces. */
function bare(sentence: string): string {
  const words = sentence.replace(/[^\p{L}\p{M}\p{N}']+/gu, " ").trim();
  return CJK_RE.test(words) ? words.replace(/ /g, "") : words;
}

const FAREWELL_RE = new RegExp(
  "(?<!\\p{L})(?:bye|good ?bye|good ?night|see (?:you|ya)|take care|farewell|talk (?:to you )?(?:later|soon)"
  + "|чао|довиждане|лека (?:нощ|вечер)|до (?:утре|скоро|после)|бай бай"
  + "|tschü(?:ss|ß|s)|ciao|auf wieder(?:sehen|hören)|bis (?:morgen|bald|später|dann)|gute nacht"
  + "|adi[óo]s|cha[ou]|hasta (?:mañana|luego|pronto)|buenas noches|nos vemos"
  + "|au revoir|à (?:demain|bientôt|plus)|bonne (?:nuit|soirée)"
  + "|arrivederci|a (?:domani|presto|dopo)|buona ?notte|ci vediamo"
  + "|doe[ig]|tot (?:ziens|morgen|straks|later|snel)|welterusten"
  + "|hej ?då|adjö|god natt|vi (?:ses|hörs))(?!\\p{L})"
  + "|さようなら|さよなら|バイバイ|じゃあね|またね|また明日|おやすみ|再见|再見|拜拜|晚安|明天见|明天見",
  "u",
);
/** The beginnings of the words for ending a call, in any of the languages: with one of them it is the assistant's to judge. */
const ENDING_RE = new RegExp(
  "(?<!\\p{L})(?:end|clos|hang(?! on)|disconnect|stop|finish|cut|drop|terminat|leave|затв|приключ|прек|спр|свърш|край|beend|leg|aufleg|trenn|schlie|schluss"
  + "|cuelg|colg|cort|cierr|cerr|termin|finaliz|acab|desconect|raccroch|coup|fini|fin à|ferm|arrêt|déconnect|chiud|finisc|interromp|riagg|riatt|stacc|ophang|opgehang|beëind|sluit|verbreek|afsluit"
  + "|lägg|avslut|avbryt|stäng|koppl|slut)|切|終|挂|掛|结束|結束|关|關|断|斷",
  "u",
);

/** What such a word has to be about to mean this call, or the words that mean it by themselves. */
const CALL_RE = new RegExp(
  "(?<!\\p{L})(?:calls?|conversation|phone|line|hang(?! on)|disconnect|разговор|обаждане|повикване|телефон|слушалка|връзка|линия"
  + "|anruf|gespräch|telefon|unterhaltung|verbindung|leitung|auf(?:legen|gelegt)|leg(?:e|en)?(?: \\p{L}+){0,3} auf$|trenn|llamada|conversaci|teléfono|comunicaci|cuelg|colg|desconect"
  + "|l'appel|cet appel|téléphon|communication|raccroch|déconnect|chiamata|conversazione|comunicazione|riagg|riatt"
  + "|gesprek|oproep|verbinding|ophang|opgehang|samtal|koppl|lägga? på(?!\\p{L})|luren)|電話|通話|会話|切|电话|通话|对话|對話|挂|掛",
  "u",
);

const NOT_RE = /(?<!\p{L})(?:don't|do not|not|never|не|недей|недейте|nicht|kein|keine|no|nunca|ne|pas|non|niet|geen|inte)(?!\p{L})|不|別|别|ない/u;

/** A "not" its clause breaks off after: it is about what the rest of the sentence says ("do not, please, end the call"). A bare "no" is an answer. */
const OPEN_NOT_RE = /(?<!\p{L})(?:don't|not|never|недей|недейте|nicht|nunca|ne|pas|niet|inte)$/u;

/** Words that ask, however they are put, for the end of this call: not "close the window", and not "don't end the call". */
export function speaksOfEndingCall(words: string): boolean {
  // One clause has to say it all: the "don't" of "I don't need anything else, you can disconnect us" belongs to another.
  return words.normalize("NFC").toLowerCase().replace(/[’‘ʼ]/g, "'").split(/[.!?…。！？\n]+/u).some((sentence) => {
    const clauses = sentence.split(/[,;:、，；：]+/u).map(bare);
    const open = clauses.findIndex((clause) => OPEN_NOT_RE.test(clause));
    return clauses.slice(0, open < 0 ? undefined : open)
      .some((clause) => ENDING_RE.test(clause) && CALL_RE.test(clause) && !NOT_RE.test(clause));
  });
}

/**
 * "OK, Mum, bye-bye, see you tomorrow": a goodbye, perhaps to somebody in the
 * room, with no word about ending anything. An assistant that takes it for a
 * request (one did, on a board, though it is told not to) is refused.
 */
export function saysOnlyGoodbye(words: string): boolean {
  const said = bare(words.normalize("NFC").toLowerCase());
  return FAREWELL_RE.test(said) && !ENDING_RE.test(said);
}

/** One finished utterance of the owner's: is it, as a whole, the request to end the call? */
export function asksToEndCall(utterance: string): boolean {
  // Words in quotation marks are somebody's, not the request itself.
  if (utterance.length > MAX_CHARS || QUOTED_RE.test(utterance)) return false;
  const sentences = utterance
    .normalize("NFC")
    .toLowerCase()
    .replace(LEADING_NO_RE, "")
    .replace(/[’‘ʼ]/g, "'")
    // Not at a colon or a comma: "the mail says: hang up" stays one sentence, and is no request.
    .split(/[.!?…。！？\n]+/u)
    .map((sentence) => bare(sentence.replace(/claw ?box/g, " ")))
    .filter(Boolean);
  const isRequest = (sentence: string) => RULES.some((rule) => rule.request.test(sentence));
  return sentences.some(isRequest) && sentences.every((sentence) => isRequest(sentence) || RULES.some((rule) => rule.polite.test(sentence)));
}
