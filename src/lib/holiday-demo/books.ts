import { BACKUP, LAUNCH, LAUNCH_BG, NOTE, PRINTER, TABLE, THANKS, TODAY, TOOLS_APP, TOOLS_APP_BG, VENUE, type ReplyBook, type ReplyPage } from "@/lib/chat-demo/reply-books";

/**
 * The free chat of the demo desktop: the conversations of the "Suggestions"
 * scenes joined into one book per language, so a visitor walks from one theme
 * into the next. What the scenes have in English only is here in Bulgarian.
 * Invented, like the rest.
 */

const page = (label: string, send: string, reply: string, next: string[] = [], more: Partial<ReplyPage> = {}): ReplyPage => ({ label, send, reply, next, ...more });

const TABLE_BG: ReplyBook = {
  start: page("Намери маса", "Намери ни маса за събота вечер, за четирима.",
    "В „Старата мелница“ има две маси за четирима в събота, и двете до прозореца: едната в 18:30, другата в 20:00. Кухнята затваря в 22:00.\n\nКоя да взема?", ["early", "late", "other"], { tools: [["web_search", "маса за четирима събота вечер"]] }),
  early: page("18:30", "Вземи тази в 18:30.", "18:30 в „Старата мелница“, четирима, до прозореца. Да я впиша ли в календара ти?", ["calendar", "calendarRemind", "noThanks"]),
  late: page("20:00", "Вземи тази в 20:00.", "20:00 в „Старата мелница“, четирима, до прозореца. Да я впиша ли в календара ти?", ["calendar", "calendarRemind", "noThanks"]),
  other: page("Нито една, потърси другаде", "Нито една от двете. Потърси другаде, моля.",
    "Още две места имат маса за четирима:\n\n- **„Сол“**, 19:15, риба, десет минути пеша\n- **„Ъгълът“**, 19:30, просто и шумно, добро за деца\n\nДа взема ли някоя от тях?", ["salt", "corner"]),
  salt: page("„Сол“, в 19:15", "Вземи „Сол“ в 19:15.", "19:15 в „Сол“, четирима. Да я впиша ли в календара ти?", ["calendar", "calendarRemind", "noThanks"]),
  corner: page("„Ъгълът“, в 19:30", "Вземи „Ъгълът“ в 19:30.", "19:30 в „Ъгълът“, четирима. Да я впиша ли в календара ти?", ["calendar", "calendarRemind", "noThanks"]),
  calendar: page("Да", "Да, впиши я в календара.", "Вписах я в календара ти за събота, с адреса."),
  calendarRemind: page("Да, и ми напомни час по-рано", "Да, впиши я в календара и ми напомни един час по-рано.", "Вписах я в календара ти за събота, с адреса и с напомняне един час по-рано."),
  noThanks: page("Не, благодаря", "Не, благодаря.", "Добре. Масата е на твое име и на входа ти трябва само то."),
};

const TODAY_BG: ReplyBook = {
  start: page("Какво има днес?", "Какво има днес?",
    "Днес са три неща:\n\n- **10:00 до 12:00:** водопроводчикът, за кухненския кран\n- **До 18:00:** Мара чака отговор за залата\n- **Вечерта:** рожденият ден на Ива, а в списъка ти няма подарък", ["gift", "room", "plumber"], { tools: [["calendar_list", undefined]] }),
  gift: page("Идеи за подарък на Ива", "Дай ми няколко идеи за подарък на Ива, до 40 €. Обича да гледа градина.",
    "Три неща, които ще ползва, всички под 40 €:\n\n1. Японска ръчна мотичка, около 24 €\n2. Семена за цветя и метална кутия за тях, около 18 €\n3. Хубави кожени ръкавици по нейна мярка, около 35 €\n\nМотичката е това, което човек не си купува сам.", ["shop", "card"]),
  room: page("Отговори на Мара за залата", "Помогни ми да отговоря на Мара за залата.",
    "Предложи две: залата при реката е за 40 души и струва 620 €, таванът е за 28 и струва 310 €. Засега сте 22.\n\nЗа коя да ѝ пиша?", ["loft", "river"]),
  plumber: page("Какво да кажа на водопроводчика?", "Какво да кажа на водопроводчика, когато дойде?",
    "Три неща ще му спестят време: капе само когато водата е топла, започна, след като вдигнаха налягането на 3 декември, и кранчето под мивката се върти трудно.", ["gift", "room"]),
  shop: page("Кое мога да купя още днес?", "Кое от тях мога да купя още днес, по път?",
    "Семената и кутията: градинският магазин на „Мелнична“ има и двете и работи до 19:00. Другите две трябва да се поръчат.", ["card"]),
  card: page("Напиши ред за картичката", "Напиши кратък ред за картичката ѝ. Без тържествени думи.", "> На единствения човек, който се радва, когато вали на рождения му ден."),
  loft: page("Таванът", "Таванът. Няма да сме повече от 28.",
    "Тогава това е отговорът до Мара:\n\n> Здравей, Мара, ще вземем тавана на 14 март. Засега сме 22, най-много 28. Благодаря, че ни го пазиш.", ["draftLoft"]),
  river: page("Залата при реката, за всеки случай", "Залата при реката, ако се запишат още хора.",
    "Тогава това е отговорът до Мара:\n\n> Здравей, Мара, ще вземем залата при реката на 14 март. Засега сме 22 и чакаме още няколко души. Благодаря, че ни я пазиш.", ["draftRiver"]),
  draftLoft: page("Направи го на чернова", "Направи го на чернова, за да го изпратя.", "Това е черновата. Прочети я, преди да тръгне.\n\nEMAIL_DRAFT:LoftBg"),
  draftRiver: page("Направи го на чернова", "Добре, направи го на чернова, за да го изпратя.", "Това е черновата. Прочети я, преди да тръгне.\n\nEMAIL_DRAFT:RiverBg"),
};

const BACKUP_BG: ReplyBook = {
  start: page("Архивът", "Влязоха ли снимките в снощния архив?", "Да. Архивът свърши в 3:12, 18,4 GB, и в него са всичките 1204 снимки, добавени от неделя насам.", ["restore", "space", "phone"], { tools: [["mcp__clawbox__backup_status"]] }),
  restore: page("Как да си върна една снимка?", "Как да си върна една снимка от архива?", "Кажи ми името ѝ или деня, в който е снимана. Намирам я в архива и слагам копие до оригинала, така че нищо не се презаписва.", ["space"]),
  space: page("За колко време стига мястото?", "За колко време стига мястото на диска с архива?", "Около 14 месеца при темпото от тази есен: 310 MB на обикновена нощ, а свободните са 131 GB.", ["restore"]),
  phone: page("Влизат ли и тези от телефона?", "Влизат ли и снимките от телефона ми?", "Само тези, които телефонът вече е изпратил на тази кутия. Последните дойдоха вчера в 21:40, по-новите влизат в архива тази нощ.", ["space"]),
};

/** What the empty chat's four ideas ask, and a few words of courtesy. The first line of each is the idea itself (chat.suggest.*). */
const HELLO: ReplyBook = {
  "hello.can": page("What can you do?", "What can you do on this box?",
    "Quite a lot, and it all stays here:\n\n- write and plan with you, from a post to a whole launch\n- build small apps and put them on this desktop\n- read your mail and your calendar, and remind you in time\n- look after the box itself: backups, disk, updates\n\nPick one and we start.", ["launch.start", "app.start", "today.start"]),
  "hello.mail": page("Summarise my unread email", "Summarise my unread email",
    "Three unread, one of them needs you:\n\n- **Mara**: two rooms are free on 14 March, she needs an answer by 18:00\n- **The printer's shop**: your posters are ready to pick up\n- **The library**: a book is due on Thursday", ["today.room", "today.start", "table.start"], { tools: [["email_list", "unread"]] }),
  "hello.app": page("Build me a small app", "Build me a small app",
    "Gladly. What should it do? If you have nothing in mind, I would start with something you will use this week.", ["app.start"]),
  "hello.health": page("Is this box healthy?", "Is this box healthy?",
    "Yes. Last night's backup finished at 3:12, the disk is 41 % full, the temperature is 46 °C and there are no updates waiting.", ["backup.space", "backup.restore", "backup.phone"], { tools: [["mcp__clawbox__clawbox_health"]] }),
};
const HELLO_BG: ReplyBook = {
  "hello.can": page("Какво можеш?", "Какво можеш да правиш на тази кутия?",
    "Доста неща, и всичко остава тук:\n\n- пиша и планирам с теб, от един пост до цяло пускане\n- правя малки приложения и ги слагам на този работен плот\n- чета пощата и календара ти и напомням навреме\n- грижа се за самата кутия: архив, диск, обновления\n\nИзбери едно и започваме.", ["launch.start", "app.start", "today.start"]),
  "hello.mail": page("Обобщи непрочетените имейли", "Обобщи непрочетените ми имейли",
    "Три непрочетени, единият чака теб:\n\n- **Мара**: две зали са свободни на 14 март, чака отговор до 18:00\n- **Печатницата**: плакатите ти са готови за вземане\n- **Библиотеката**: една книга е за връщане в четвъртък", ["today.room", "today.start", "table.start"], { tools: [["email_list", "unread"]] }),
  "hello.app": page("Направи ми малко приложение", "Направи ми малко приложение",
    "С удоволствие. Какво да прави? Ако нямаш нещо наум, бих започнал с такова, което ще ползваш още тази седмица.", ["app.start"]),
  "hello.health": page("Наред ли е тази кутия?", "Наред ли е тази кутия?",
    "Да. Снощният архив свърши в 3:12, дискът е пълен на 41 %, температурата е 46 °C и няма чакащи обновления.", ["backup.space", "backup.restore", "backup.phone"], { tools: [["mcp__clawbox__clawbox_health"]] }),
};

/** A theme's first page under a label that says something before the theme has begun. */
const opening = (book: ReplyBook, label: string): ReplyBook => ({ ...book, start: { ...book.start, label } });

/** Several books as one: `launch.friday` is the page `friday` of the book `launch`. */
function join(parts: Record<string, ReplyBook>, rest: ReplyBook): ReplyBook {
  const all = Object.entries(parts).flatMap(([name, book]) => Object.entries(book).map(([id, p]) => [`${name}.${id}`, { ...p, next: p.next.map((n) => `${name}.${n}`) }] as const));
  return { ...rest, ...Object.fromEntries(all) };
}

const DRAFT = "Here is the draft. Read it before it goes.\n\nEMAIL_DRAFT:";
/** The scene's answer promises a draft; here the promise can be kept. */
const TODAY_ON: ReplyBook = {
  ...TODAY,
  loft: { ...TODAY.loft, reply: TODAY.loft.reply.replace(/\n\nSay the word.*$/, ""), next: ["draftLoft"] },
  river: { ...TODAY.river, reply: TODAY.river.reply.replace(/\n\nSay the word.*$/, ""), next: ["draftRiver"] },
  draftLoft: page("Put it in a draft", "Put it in a draft for me to send.", `${DRAFT}LoftEn`),
  draftRiver: page("Put it in a draft", "All right, put it in a draft for me to send.", `${DRAFT}RiverEn`),
};

export type TalkLanguage = "en" | "bg";
export const BOOKS: Record<TalkLanguage, ReplyBook> = {
  en: join({ launch: opening(LAUNCH, "Plan a launch"), app: opening(TOOLS_APP, "An app for lent tools"), table: opening(TABLE, "A table for Saturday"), today: TODAY_ON, backup: BACKUP, note: NOTE, printer: PRINTER, basil: THANKS, venue: VENUE }, HELLO),
  bg: join({ launch: opening(LAUNCH_BG, "Планирай пускане"), app: opening(TOOLS_APP_BG, "Приложение за инструменти"), table: opening(TABLE_BG, "Маса за събота"), today: TODAY_BG, backup: BACKUP_BG }, HELLO_BG),
};

const mail = (id: string, subject: string, body: string) => ({ id, from: "owner@studio.example", to: ["mara@northlight.example"], cc: [], bcc: [], subject, body, bodyTruncated: false, attachments: [] });
export const DRAFTS = [
  mail("LoftEn", "The loft on 14 March", "Hi Mara,\n\nwe will take the loft on 14 March. We are 22 for now, 28 at most.\n\nThank you for holding it."),
  mail("RiverEn", "The river room on 14 March", "Hi Mara,\n\nwe will take the river room on 14 March. We are 22 for now and expect a few more.\n\nThank you for holding it."),
  mail("LoftBg", "Таванът на 14 март", "Здравей, Мара,\n\nще вземем тавана на 14 март. Засега сме 22, най-много 28.\n\nБлагодаря, че ни го пазиш."),
  mail("RiverBg", "Залата при реката на 14 март", "Здравей, Мара,\n\nще вземем залата при реката на 14 март. Засега сме 22 и чакаме още няколко души.\n\nБлагодаря, че ни я пазиш."),
  mail("Rooms1", "Holding both rooms until Friday", "Hi Mara,\n\ncould you hold both the river room and the loft until Friday at 18:00? We will know the number of guests by then.\n\nKind regards"),
];
