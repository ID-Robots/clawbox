import type { ReplySuggestion } from "@/lib/chat-reply-suggestions";

/**
 * The conversations behind the "Suggestions" scenes: every reply a scene
 * offers, with the answer it gets and what is offered after that. So a bubble
 * leads somewhere whoever presses it, the script or the reviewer. Invented, as
 * everything on the demo is.
 */
export interface ReplyPage extends ReplySuggestion {
  reply: string;
  tools?: [string, string?][];
  /** The pages offered after this answer. None is a good answer too. */
  next: string[];
  /** A coding run starts with this answer: its task and its steps. */
  builds?: { task: string; steps: string[] };
}
export type ReplyBook = Record<string, ReplyPage>;

const page = (label: string, send: string, reply: string, next: string[] = [], more: Partial<ReplyPage> = {}): ReplyPage => ({ label, send, reply, next, ...more });

export const offered = (book: ReplyBook, ids: readonly string[]): ReplySuggestion[] => ids.map((id) => ({ label: book[id].label, send: book[id].send }));

export const LAUNCH: ReplyBook = {
  start: page("Plan the launch", "Help me plan the launch of the new harbour mugs. There are 40 of them and they go on sale on Friday.",
    "Forty is the story here, so say the number and let nobody think it is a sale. Three posts are enough:\n\n1. **Wednesday**, a teaser: the glaze up close, no price.\n2. **Friday at 10:00**, the launch: the number, the price, the link.\n3. **Saturday**, a mug in use, and how many are left.\n\nThe Friday post carries the most weight.", ["friday", "teaser", "photos"]),
  friday: page("Write the Friday post", "Write the Friday launch post. Friendly, short, and say that there are only 40.",
    "> Forty mugs, glazed in the colours of the harbour at six in the morning. No two are quite the same.\n>\n> They go on sale today at 10:00, 28 each. When they are gone, they are gone.\n>\n> The link is in our profile.\n\nIt is 41 words, so it shows in full without “read more”.", ["shorter", "newsletter", "remind"]),
  teaser: page("Start with Wednesday's teaser", "Write the teaser for Wednesday first. Do not give the price away.",
    "> Six in the morning, just before the ferry. We spent all winter trying to put that colour on a mug.\n>\n> Friday, 10:00.\n\nPost it with one close photo of the glaze and nothing else in the frame.", ["friday", "photos"]),
  photos: page("Which photos do I need?", "Which photos do I need for the three posts?",
    "Four, and you can take them in one morning by the window:\n\n- **Teaser:** the glaze from 10 cm away\n- **Launch:** all 40 on one table, from above\n- **Launch, second picture:** one mug in a hand, for the size\n- **Saturday:** a mug with coffee in it, half drunk", ["friday", "teaser"]),
  shorter: page("Make it shorter", "Make the Friday post shorter, two sentences at most.",
    "> Forty mugs in the colours of the harbour at six in the morning. Today at 10:00, 28 each, link in our profile.", ["newsletter", "remind"]),
  newsletter: page("Turn it into the newsletter", "Turn the Friday post into the newsletter for the same morning.",
    "**Subject:** Forty mugs, today at 10:00\n\nGood morning,\n\nyou are reading this before anyone else sees the post. The harbour mugs are ready: 40 pieces, 28 each, every glaze a little different. They go on sale at 10:00.\n\nIf you want one that leans to blue, answer this mail and we will put it aside until noon.", ["subjects", "remind", "saturday"]),
  subjects: page("Three more subject lines", "Give me three more subject lines for the newsletter.",
    "1. The colour of the harbour at six\n2. 40 mugs, and you hear it first\n3. Yours until noon, if you answer\n\nI would send the second one. It says what it is and gives a reason to open it now.", ["remind", "saturday"]),
  remind: page("Remind me on Friday at 9:45", "Remind me on Friday at 9:45 to publish the post.",
    "I will remind you on Friday at 9:45, with the text of the post in the reminder, ready to copy.", ["saturday"]),
  saturday: page("Draft Saturday's follow-up", "Draft the follow-up for Saturday. I will fill in how many are left.",
    "> Yesterday there were 40 on the shelf. This morning there are __.\n>\n> This one went to Ana, who already says it makes the coffee better. We did not argue.\n\nPut the number in on Saturday, and leave the link where it was.", []),
};

export const LAUNCH_BG: ReplyBook = {
  start: page("Планирай пускането", "Помогни ми да планирам пускането на новите чаши „Пристанище“. Общо 40 броя, пускаме ги в петък.",
    "Силното тук е числото 40. Кажи го направо, без да звучи като намаление. Стигат три публикации:\n\n1. **Сряда**, загатване: глазурата отблизо, без цена.\n2. **Петък в 10:00**, пускането: броят, цената, линкът.\n3. **Събота**, чаша в употреба и колко са останали.\n\nНай-важна е тази в петък.", ["friday", "teaser", "photos"]),
  friday: page("Напиши поста за петък", "Напиши поста за петък. Приятелски, кратък, и да се разбере, че са само 40.",
    "> Четирийсет чаши с цветовете на пристанището в шест сутринта. Няма две напълно еднакви.\n>\n> От днес в 10:00, по 28 € едната. Свършат ли, няма повече.\n>\n> Линкът е в профила ни.\n\nКратък е и се вижда целият, без „виж още“.", ["shorter", "newsletter", "remind"]),
  teaser: page("Започни с поста за сряда", "Напиши първо загатването за сряда. Не издавай цената.",
    "> Шест сутринта, малко преди ферибота. Цяла зима се опитвахме да сложим този цвят върху чаша.\n>\n> Петък, 10:00.\n\nСложи една снимка на глазурата отблизо и нищо друго в кадъра.", ["friday", "photos"]),
  photos: page("Какви снимки ми трябват?", "Какви снимки ми трябват за трите поста?",
    "Четири. Ще ги направиш за една сутрин до прозореца:\n\n- **Сряда:** глазурата от 10 см\n- **Петък:** всичките 40 на една маса, отгоре\n- **Петък, втора снимка:** чаша в ръка, за да личи размерът\n- **Събота:** чаша с кафе, наполовина изпита", ["friday", "teaser"]),
  shorter: page("Направи го по-кратък", "Направи поста за петък по-кратък, най-много две изречения.",
    "> Четирийсет чаши с цветовете на пристанището в шест сутринта. Днес в 10:00, по 28 €, линкът е в профила ни.", ["newsletter", "remind"]),
  newsletter: page("Направи от него бюлетин", "Направи от поста за петък бюлетин за същата сутрин.",
    "**Тема:** Четирийсет чаши, днес в 10:00\n\nДобро утро,\n\nчетете това преди всички останали. Чашите „Пристанище“ са готови: 40 броя, по 28 €, всяка с малко различна глазура. Пускаме ги в 10:00.\n\nАко искате по-синя, отговорете на този имейл и ще ви я запазим до обяд.", ["subjects", "remind", "saturday"]),
  subjects: page("Още три теми за имейла", "Дай ми още три теми за бюлетина.",
    "1. Цветът на пристанището в шест\n2. 40 чаши, и вие научавате първи\n3. Ваша е до обяд, ако отговорите\n\nАз бих пратил втората. Казва какво е и дава причина да се отвори веднага.", ["remind", "saturday"]),
  remind: page("Напомни ми в петък в 9:45", "Напомни ми в петък в 9:45 да публикувам поста.",
    "Ще ти напомня в петък в 9:45. Текстът на поста ще е в напомнянето, готов за копиране.", ["saturday"]),
  saturday: page("Напиши и поста за събота", "Напиши поста за събота. Аз ще попълня колко са останали.",
    "> Вчера на рафта имаше 40. Тази сутрин са __.\n>\n> Тази отиде при Ана, която вече твърди, че кафето е по-хубаво. Не спорихме.\n\nВпиши числото в събота и остави линка на същото място.", []),
};

export const TOOLS_APP: ReplyBook = {
  start: page("Plan the app", "I want a small app that remembers who borrowed my tools.",
    "That fits on three small screens:\n\n- **Out now:** who has what, and since when\n- **Lend:** pick a tool, type a name, done in two taps\n- **My tools:** the list, each with its history\n\nIt would run on this box and open on your phone. Nothing is built yet.", ["build", "remind", "photo"]),
  remind: page("Remind me after two weeks", "Add a reminder when a tool has been out for more than two weeks.",
    "Added to the plan: after 14 days the tool turns amber under **Out now**, and you get one notice at 9:00. One per tool, so it does not nag.\n\nYou can give a tool its own number of days, for the ladder that is always out longer.", ["build", "photo", "message"]),
  photo: page("Can it keep a photo of each tool?", "Can it keep a photo of each tool?",
    "Yes. You take it with the phone when you add the tool, and it stays on this box. It helps most with things that look alike, such as the two drills.\n\nI have put it in the plan.", ["build", "remind"]),
  message: page("Write the message to the borrower", "When a tool is late, also write me a message I can send to the person.",
    "Then the notice gets a button, **Write to them**. It fills in “Hi Marko, do you still need the angle grinder?” and leaves the sending to you.\n\nThe plan now has the three screens, the reminder and this message.", ["build", "photo"]),
  build: page("Looks good, build it", "The plan looks good. Build it.",
    "On it. The build is running below, and you can keep chatting meanwhile.", ["list", "phone"], { tools: [["mcp__clawbox__coding_agent_run"]], builds: { task: "Build a tool lending app with reminders", steps: ["Lay out the three screens", "Store loans on the box", "Add the reminder", "Check it on a phone screen"] } }),
  list: page("Add my tools from a list", "I have my tools in a list. How do I get them into the app?",
    "Paste the list here, one tool on each line. I will pass it to the build, so the app opens with your tools already in it.", []),
  phone: page("How do I open it on my phone?", "How will I open the app on my phone?",
    "On the same Wi-Fi, open `clawbox.local` in the phone's browser and tap the app. To have it beside your other apps, use “Add to home screen” in the browser's menu.", ["list"]),
};

export const TOOLS_APP_BG: ReplyBook = {
  start: page("Планирай приложението", "Искам малко приложение, което помни кой ми е взел инструментите.",
    "Събира се в три малки екрана:\n\n- **Навън сега:** кой какво държи и откога\n- **Дай назаем:** избираш инструмент, пишеш име, две докосвания\n- **Моите инструменти:** списъкът и историята на всеки\n\nЩе работи на тази кутия и ще се отваря от телефона. Още нищо не е направено.", ["build", "remind", "photo"]),
  remind: page("Напомняй ми след две седмици", "Добави напомняне, когато инструмент е навън повече от две седмици.",
    "Добавих го в плана: след 14 дни инструментът става жълт в **Навън сега** и получаваш едно известие в 9:00. По едно на инструмент, за да не досажда.\n\nЗа стълбата, която винаги се бави, можеш да зададеш отделен брой дни.", ["build", "photo", "message"]),
  photo: page("Може ли със снимка на всеки?", "Може ли да пази снимка на всеки инструмент?",
    "Да. Снимаш го с телефона, когато го добавяш, и снимката остава на тази кутия. Най-полезно е за еднаквите на вид, като двете бормашини.\n\nДобавих го в плана.", ["build", "remind"]),
  message: page("Напиши и съобщение до човека", "Когато инструмент закъснее, напиши ми и съобщение, което да пратя на човека.",
    "Тогава известието получава бутон **Пиши му**. Попълва „Здрасти, Марко, трябва ли ти още ъглошлайфът?“, а изпращането остава за теб.\n\nВ плана вече са трите екрана, напомнянето и това съобщение.", ["build", "photo"]),
  build: page("Добре е, направи го", "Планът е добър. Направи го.",
    "Започвам. Работата върви отдолу, а ти можеш да продължиш да пишеш тук.", ["list", "phone"], { tools: [["mcp__clawbox__coding_agent_run"]], builds: { task: "Приложение за заети инструменти с напомняния", steps: ["Подреждане на трите екрана", "Запазване на заемите на кутията", "Добавяне на напомнянето", "Проверка на екран на телефон"] } }),
  list: page("Добави инструментите от списък", "Имам инструментите си в списък. Как да ги вкарам в приложението?",
    "Постави списъка тук, по един инструмент на ред. Ще го предам на разработката и приложението ще се отвори с твоите инструменти.", []),
  phone: page("Как да го отворя на телефона?", "Как ще отворя приложението на телефона си?",
    "В същата Wi-Fi мрежа отвори `clawbox.local` в браузъра на телефона и докосни приложението. За да е до другите ти приложения, избери „Добавяне към началния екран“ от менюто на браузъра.", ["list"]),
};

export const TABLE: ReplyBook = {
  start: page("Find a table", "Find us a table for Saturday evening, four people.",
    "The Old Mill has two tables for four on Saturday, both by the window: one at 18:30 and one at 20:00. The kitchen closes at 22:00.\n\nWhich one should I take?", ["early", "late", "other"], { tools: [["web_search", "table for four saturday evening"]] }),
  early: page("18:30", "Take the one at 18:30.",
    "18:30 at the Old Mill, four people, by the window. Shall I put it in your calendar?", ["calendar", "calendarRemind", "noThanks"]),
  late: page("20:00", "Take the one at 20:00.",
    "20:00 at the Old Mill, four people, by the window. Shall I put it in your calendar?", ["calendar", "calendarRemind", "noThanks"]),
  other: page("Neither, look somewhere else", "Neither of them. Look somewhere else, please.",
    "Two others have room for four:\n\n- **Salt**, 19:15, fish, ten minutes on foot\n- **Corner Kitchen**, 19:30, simple and loud, good for children\n\nShould I take one of these?", ["salt", "corner"]),
  salt: page("Salt, at 19:15", "Take Salt at 19:15.", "19:15 at Salt, four people. Shall I put it in your calendar?", ["calendar", "calendarRemind", "noThanks"]),
  corner: page("Corner Kitchen, at 19:30", "Take Corner Kitchen at 19:30.", "19:30 at Corner Kitchen, four people. Shall I put it in your calendar?", ["calendar", "calendarRemind", "noThanks"]),
  calendar: page("Yes", "Yes, put it in my calendar.", "It is in your calendar for Saturday, with the address.", []),
  calendarRemind: page("Yes, and remind me an hour before", "Yes, put it in my calendar and remind me an hour before.", "It is in your calendar for Saturday, with the address and a reminder one hour before.", []),
  noThanks: page("No, thanks", "No, thanks.", "All right. The table is under your name, and that is all you need at the door.", []),
};

export const TODAY: ReplyBook = {
  start: page("What is on today?", "What is on today?",
    "Three things today:\n\n- **10:00 to 12:00:** the plumber, for the kitchen tap\n- **By 18:00:** Mara needs your answer about the workshop room\n- **Evening:** Iva's birthday dinner, and I see no present on your list", ["gift", "room", "plumber"], { tools: [["calendar_list", undefined]] }),
  gift: page("Ideas for Iva's present", "Give me a few ideas for Iva's present, up to 40. She likes gardening.",
    "Three she would use, all under 40:\n\n1. A Japanese hand hoe, about 24\n2. Seeds for a cutting garden and a tin to keep them in, about 18\n3. Good leather gloves in her size, about 35\n\nThe hoe is the one people do not buy for themselves.", ["shop", "card"]),
  room: page("Answer Mara about the room", "Help me answer Mara about the workshop room.",
    "She offered two: the river room seats 40 and costs 620, the loft seats 28 and costs 310. You have 22 people so far.\n\nWhich one shall I write to her about?", ["loft", "river"]),
  plumber: page("What should I tell the plumber?", "What should I tell the plumber when he comes?",
    "Three things save him time: it drips only when the water is hot, it started after the pressure was raised on 3 December, and the valve under the sink is stiff.", ["gift", "room"]),
  shop: page("Which can I still buy today?", "Which of them can I still buy today, on the way?",
    "The seeds and the tin: the garden shop on Mill Street has both and is open until 19:00. The other two would have to be ordered.", ["card"]),
  card: page("Write a line for the card", "Write a short line for her birthday card. Nothing solemn.",
    "> For the only person who is glad when it rains on her birthday.", []),
  loft: page("The loft", "The loft. We are not going to be more than 28.", "Then here is the answer to Mara:\n\n> Hi Mara, we will take the loft on 14 March. We are 22 for now, 28 at most. Thank you for holding it.\n\nSay the word and I will put it in a draft for you to send.", []),
  river: page("The river room, to be safe", "The river room, in case more people sign up.", "Then here is the answer to Mara:\n\n> Hi Mara, we will take the river room on 14 March. We are 22 for now and expect a few more. Thank you for holding it.\n\nSay the word and I will put it in a draft for you to send.", []),
};

export const PRINTER: ReplyBook = {
  start: page("The printer", "The printer in the hall has stopped printing properly.",
    "Let us find out which kind of trouble it is. What do you see?", ["stripes", "blinking", "offline"]),
  stripes: page("It prints, but every page has grey stripes across it", "It prints, but every page comes out with grey stripes across it.",
    "That is a dirty print head, not a broken printer. On its panel choose **Maintenance**, then **Clean print head**, and print one test page. It takes about two minutes.\n\nTell me how the test page looks.", ["clean"]),
  blinking: page("The light on the front blinks red and nothing happens", "The light on the front blinks red and nothing else happens.",
    "Red and blinking means paper it cannot pull. Open the back cover, take out anything torn, close it and press the button once.\n\nTell me when the light is steady.", ["clean"]),
  offline: page("The computer says it is offline, but the cable is in", "The computer says the printer is offline, although the cable is in.",
    "Switch the printer off at its button, count to ten and switch it on again. If it is still offline after a minute, the address it had is gone and I will find the new one.\n\nTell me what the computer says then.", ["clean"]),
  clean: page("It works again, thank you", "It works again, thank you.", "Good. It will want the same cleaning in a few months if it stands unused.", []),
};

export const THANKS: ReplyBook = {
  start: page("The basil", "The basil has yellow leaves again. What am I doing wrong?",
    "Most likely too much water. Yellow from the bottom up, with soil that is still wet, is roots that cannot breathe. Let it dry until the pot feels light, then water it from below.", ["often", "save"]),
  often: page("How do I tell when it is dry?", "How do I tell when it is dry enough?", "Lift the pot. After a week you will know the difference between light and heavy better than any sensor does.", []),
  save: page("Can the yellow leaves recover?", "Can the yellow leaves recover?", "No, but the plant can. Pinch them off just above a pair of green leaves and it grows two stems from there.", []),
  thanks: page("Thank you", "That was it, it looks much better. Thank you!", "Glad to hear it. Enjoy the pesto.", []),
};

export const NOTE: ReplyBook = {
  start: page("A note for the neighbours", "Write a short note to the neighbours about the drilling on Thursday.",
    "> Dear neighbours,\n>\n> on Thursday we are putting up shelves and there will be some drilling, starting at 10:00. We will keep it as short as we can.\n>\n> Thank you for your patience.", ["ends", "warmer", "phone"]),
  ends: page("Say when it ends", "Say that it ends by 16:00.", "> Dear neighbours,\n>\n> on Thursday we are putting up shelves and there will be some drilling between 10:00 and 16:00. After that it is quiet again.\n>\n> Thank you for your patience.", ["warmer", "phone"]),
  warmer: page("Make it a little warmer", "Make it a little warmer.", "> Dear neighbours,\n>\n> on Thursday from 10:00 our shelves finally go up, so you will hear the drill for a while. We are sorry about that, and there is coffee at our place for anyone who needs to flee.", ["ends", "phone"]),
  phone: page("Add a phone number", "Add a line with my phone number, in case somebody is asleep.", "I have added this at the end:\n\n> If somebody is sleeping or working from home, call us and we will stop for a while: ____\n\nPut your number in the gap, I did not want to guess which one you give to neighbours.", ["warmer"]),
};

export const BACKUP: ReplyBook = {
  start: page("The backup", "Did last night's backup include the photos?",
    "Yes. It finished at 3:12 with 18.4 GB in it, and all 1,204 photos added since Sunday are there.", ["restore", "space", "phone"], { tools: [["mcp__clawbox__backup_status"]] }),
  restore: page("How would I get one photo back?", "How would I get a single photo back from the backup?", "Tell me its name or the day it was taken. I look it up in the backup and put a copy beside the original, so nothing is overwritten.", ["space"]),
  space: page("How long will the space last?", "How long will the space on the backup drive last?", "About 14 months at the pace of this autumn: 310 MB on a normal night, and 131 GB still free.", ["restore"]),
  phone: page("Are the phone's photos in it too?", "Are the photos from my phone in it too?", "Only those the phone has already sent to this box. The last ones arrived yesterday at 21:40, so anything newer will be in tonight's backup.", ["space"]),
};

export const VENUE: ReplyBook = {
  start: page("Ask Mara", "Ask Mara to hold both rooms until Friday.", "Here is the draft. Change anything you like before it goes.\n\nEMAIL_DRAFT:Rooms1", ["remind", "compare"]),
  remind: page("Remind me if she has not answered", "Remind me on Thursday if Mara has not answered by then.", "I will look on Thursday at 16:00 and tell you only if there is no answer from her.", ["compare"]),
  compare: page("Compare the two rooms for me", "Compare the two rooms for me.", "| | River room | Loft |\n|---|---|---|\n| Seats | 40 | 28 |\n| Projector | yes | no |\n| Price | 620 | 310 |\n\nWith 22 people signed up, the loft is enough, if you can bring a projector.", ["remind"]),
};

/** What free chat offers once a scene is over: each of these has an answer of its own on the demo. */
export const FREE_REPLIES: ReplySuggestion[] = [
  { label: "Show me a table", send: "Compare the rooms of this week in a table." },
  { label: "Tell me a short story", send: "Tell me a short story." },
  { label: "What takes up the disk?", send: "Which command shows what takes up the disk?" },
];

/** The page a message is the reply of, wherever it was pressed or typed. */
export function pageFor(book: ReplyBook | undefined, text: string): ReplyPage | undefined {
  return book && Object.values(book).find((entry) => entry.send === text.trim());
}
