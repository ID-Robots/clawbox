import { json, type AppBox } from "./app-boxes";
import type { Leaf } from "./prime-radiant-pages";

/** The made-up household's wiki, told in Bulgarian (TASK-3907): a box that speaks Bulgarian writes its pages in Bulgarian. */
const SAID: Record<string, string> = {
  "Lease of the flat on Linden Street": "Договор за жилището на ул. „Липа“",
  "The flat is rented until 31 August 2027 for 640 a month, with a deposit of 1,200.": "Жилището е наето до 31 август 2027 г. за 640 на месец, с депозит 1200.",
  "Notice given after the 5th counts from the next month. Damage is taken from the deposit only when both sides have written it down.": "Предизвестие след 5-о число тече от следващия месец. Щети се удържат от депозита само ако и двете страни са ги записали.",
  "The lease ends on 31 August 2027.": "Договорът изтича на 31 август 2027 г.",
  "31 August 2027": "31 август 2027 г.",
  "The rent is 640 a month, paid by the 5th.": "Наемът е 640 на месец и се плаща до 5-о число.",
  "The deposit is 1,200 and comes back within 14 days after the flat is handed over.": "Депозитът е 1200 и се връща до 14 дни след предаване на жилището.",
  "1,200": "1200",
  "Either side may end it with two months' notice in writing.": "Всяка страна може да го прекрати с двумесечно писмено предизвестие.",
  "One small pet is allowed.": "Разрешен е един малък домашен любимец.",
  "No animals may be kept in the flat.": "В жилището не се държат животни.",
  "The lease allows one small pet, the house rules allow none.": "Договорът разрешава един малък любимец, правилникът на входа не разрешава никакъв.",
  "Petar Kolev, landlord": "Петър Колев, наемодател",
  "He owns the flat on Linden Street and answers best in the evening.": "Жилището на ул. „Липа“ е негово; най-лесно се намира вечер.",
  "He prefers a call after 18:00.": "Предпочита да му се обаждат след 18:00.",
  "He pays for repairs of pipes and wiring.": "Той плаща за ремонт на тръби и инсталация.",
  "The flat on Linden Street": "Жилището на ул. „Липа“",
  "Two rooms on the third floor, 68 m², with a bathroom done anew in June.": "Две стаи на третия етаж, 68 м², с баня, направена наново през юни.",
  "The flat is 68 m² on the third floor.": "Жилището е 68 м², на третия етаж.",
  "The water meter stands behind the bathroom door.": "Водомерът е зад вратата на банята.",
  "The new bathroom": "Новата баня",
  "Finished in June: new tiles, new pipes, 2,340 in all.": "Готова през юни: нови плочки, нови тръби, общо 2340.",
  "The bathroom cost 2,340 in all.": "Банята струва общо 2340.",
  "14 m² of floor tiles, 412.80, paid on 6 June.": "14 м² подови плочки, 412,80, платени на 6 юни.",
  "The work is under warranty for two years.": "Работата е с гаранция две години.",
  "The Tile Yard": "Складът за плочки",
  "The shop the bathroom tiles came from. It keeps the batch number for a year.": "Оттам са плочките за банята. Пазят номера на партидата една година.",
  "Our tiles are batch 7-114.": "Нашите плочки са от партида 7-114.",
  "Keep the old tiles in the hall": "Старите плочки в антрето остават",
  "Decided in May: the hall keeps its old tiles, because the lease asks for them back.": "Решено през май: в антрето остават старите плочки, защото договорът ги иска обратно.",
  "The hall tiles belong to the flat and may not be taken out.": "Плочките в антрето са част от жилището и не се махат.",
  "Internet at home": "Интернет вкъщи",
  "200 Mbit for 18.90 a month, free to leave after 14 February 2027.": "200 Mbit за 18,90 на месец, без задължение след 14 февруари 2027 г.",
  "It costs 18.90 a month.": "Струва 18,90 на месец.",
  "It can be ended from 14 February 2027.": "Може да се прекрати от 14 февруари 2027 г.",
  "Home insurance": "Застраховка на дома",
  "Fire, water and theft, 96 a year, renewed every October.": "Пожар, вода и кражба, 96 на година, подновява се всеки октомври.",
  "It costs 96 a year.": "Струва 96 на година.",
  "It costs 104 a year.": "Струва 104 на година.",
  "Its document Documents/insurance.pdf changed.": "Документът ѝ Documents/insurance.pdf се промени.",
  "Damage has to be reported within three days.": "За щета се съобщава до три дни.",
  "Electricity, month by month": "Токът месец по месец",
  "About 212 kWh a month; the heater is a third of it.": "Около 212 kWh на месец; една трета от тях е печката.",
  "The flat uses 212 kWh a month on average.": "Жилището харчи средно 212 kWh на месец.",
  "What a month costs": "Колко струва един месец",
  "Rent, power, internet and insurance come to about 740 a month.": "Наем, ток, интернет и застраховка са около 740 на месец.",
  "Fixed costs are about 740 a month.": "Постоянните разходи са около 740 на месец.",
  "Asked twice for the soup recipe. Her birthday is on 11 March.": "Два пъти пита за рецептата за супата. Рожденият ѝ ден е на 11 март.",
  "Her birthday is on 11 March.": "Рожденият ѝ ден е на 11 март.",
  "She likes the station house more than the coast.": "Къщата на гарата ѝ харесва повече от морето.",
  "Lentil soup": "Супа от леща",
  "The one everybody asks for: red lentils, carrots, a spoon of vinegar at the end.": "Тази, за която всички питат: червена леща, моркови и лъжица оцет накрая.",
  "The vinegar goes in after the pot is off the heat.": "Оцетът се слага, след като тенджерата слезе от котлона.",
  "Flatbread": "Питки",
  "500 g flour, 300 ml water, an hour's rest, two minutes a side.": "500 г брашно, 300 мл вода, час почивка, по две минути от страна.",
  "The dough rests for an hour.": "Тестото почива един час.",
  "The station house by the lake": "Къщата на гарата до езерото",
  "Two rooms in the old station, 40 minutes from the lake, open from April to October.": "Две стаи в старата гара, на 40 минути от езерото, отворени от април до октомври.",
  "It is open from April to October.": "Отворена е от април до октомври.",
  "A night costs 44 for two.": "Нощувка за двама струва 44.",
  "The old railway": "Старата железница",
  "A narrow line with four trains a day. Tickets are sold on the train.": "Теснолинейка с четири влака на ден. Билети се продават във влака.",
  "Four trains a day run in each direction.": "Във всяка посока вървят по четири влака на ден.",
  "The greenhouse": "Оранжерията",
  "Waters itself at 07:00 when the soil is dry, and opens its window above 27.5 °C.": "Полива се сама в 07:00, ако почвата е суха, и отваря прозореца си над 27,5 °C.",
  "It waters at 07:00 when the soil is under 30%.": "Полива в 07:00, ако влагата в почвата е под 30%.",
  "The window opens above 27.5 °C.": "Прозорецът се отваря над 27,5 °C.",
  "The window opens above 25 °C.": "Прозорецът се отваря над 25 °C.",
  "Two temperatures are written for the same window.": "За един и същ прозорец са записани две температури.",
  "Water the greenhouse by hand": "Ръчно поливане на оранжерията",
  "The tap is behind the left bench; ten minutes are enough.": "Кранът е зад лявата маса; стигат десет минути.",
  "Ten minutes of water are enough for both beds.": "Десет минути вода стигат и за двете лехи.",
  "The workshop": "Работилницата",
  "Rented by the month since spring. Open on weekdays, 9 to 17.": "Наема се по месеци от пролетта. Отворена в делнични дни от 9 до 17.",
  "It is open from 9 to 17 on weekdays.": "Отворена е от 9 до 17 в делнични дни.",
  "The workshop costs 210 a month.": "Работилницата струва 210 на месец.",
  "Orders this year": "Поръчките тази година",
  "31 orders so far, most of them shelves; the largest was 1,860.": "31 поръчки досега, повечето рафтове; най-голямата е за 1860.",
  "There were 31 orders by the end of November.": "До края на ноември има 31 поръчки.",
  "Timber from the sawmill": "Дървен материал от дъскорезницата",
  "Oak and ash, brought every second Tuesday. Payment within 30 days.": "Дъб и ясен, идват всеки втори вторник. Плаща се до 30 дни.",
  "The sawmill wants its money within 30 days.": "На дъскорезницата се плаща до 30 дни.",
  "No orders for the weekend": "Без поръчки за почивните дни",
  "Decided in September: nothing is promised for a Saturday.": "Решено през септември: нищо не се обещава за събота.",
  "Since 1 September no order is promised for a weekend.": "От 1 септември не се обещава поръчка за почивен ден.",
  "Things to ask one day": "Неща, които да се питат някой ден",
  "Loose notes that belong to nothing else yet.": "Бележки, които още не са към нищо друго.",
  "There are four open questions in the notes.": "В бележките има четири отворени въпроса.",
  "When does the lease end?": "Кога изтича договорът за жилището?",
  "How much is the deposit for the flat?": "Колко е депозитът за жилището?",
  "When does the greenhouse water itself?": "Кога се полива оранжерията?",
  "At 07:00, if the soil is under 30%": "В 07:00, ако влагата в почвата е под 30%",
  "Which batch are the bathroom tiles?": "От коя партида са плочките в банята?",
  "What does a night in the station house cost?": "Колко струва нощувка в къщата на гарата?",
  "52 for two": "52 за двама",
  "The wiki says 44.": "В уикито пише 44.",
  "The page is due to be checked again.": "Време е страницата да се провери отново.",
  "The page holds what looks like a password.": "На страницата има нещо, което прилича на парола.",
  "No page links to this one.": "Никоя страница не сочи към тази.",
  "The page was due to be checked again.": "Време е страницата да се провери отново.",
  "The page is longer than 4,000 characters.": "Страницата е по-дълга от 4000 знака.",
  "The lease: money": "Договорът: пари",
  "The lease: notice and handing over": "Договорът: предизвестие и предаване",
  "Key facts": "Важни факти",
  "Related": "Свързани страници",
  "(none)": "(няма)",
};
const pairs = (en: string, bg: string): Record<string, string> => { const to = bg.split("|"); return Object.fromEntries(en.split("|").map((one, i) => [one, to[i]])); };
const MONTHS = pairs("January|February|March|April|May|June|July|August|September|October|November|December", "януари|февруари|март|април|май|юни|юли|август|септември|октомври|ноември|декември");
const NAMES: Record<string, string> = {
  ...pairs("Tomatoes|Basil|Peppers|Cucumbers|Strawberries|Mint|Rosemary|Thyme|Parsley|Dill|Lettuce|Spinach|Radishes|Carrots|Beans|Peas|Garlic|Onions|Sunflowers|Lavender|Marigolds|Roses|Raspberries|Rhubarb", "Домати|Босилек|Чушки|Краставици|Ягоди|Мента|Розмарин|Мащерка|Магданоз|Копър|Маруля|Спанак|Репички|Моркови|Фасул|Грах|Чесън|Лук|Слънчогледи|Лавандула|Тагетес|Рози|Малини|Ревен"),
  ...pairs("Stuffed peppers|Bean stew|Potato salad|Apple cake|Plum jam|Pickled cucumbers|Tomato sauce|Rice pudding|Cheese pie|Pumpkin soup|Fish with lemon|Walnut bread|Yoghurt soup|Quince jelly", "Пълнени чушки|Боб яхния|Картофена салата|Ябълков кейк|Сладко от сливи|Кисели краставички|Доматен сос|Мляко с ориз|Баница|Крем супа от тиква|Риба с лимон|Орехов хляб|Таратор|Желе от дюли"),
  ...pairs("The lake|The coast in September|The monastery road|The waterfall|The market town|The mountain hut|The cave|The vineyard|The river camp|The old bridge|The lighthouse|The rose valley", "Езерото|Морето през септември|Пътят към манастира|Водопадът|Градчето с пазара|Планинската хижа|Пещерата|Лозето|Къмпингът на реката|Старият мост|Фарът|Долината на розите"),
  ...pairs("Tiles|Pipes and fittings|Paint|Lamp for the hall|Oak boards|Screws and hinges|Washing machine|Garden hose|Seeds|Greenhouse film|Drill bits|Wood glue|Work gloves|Bicycle repair|Window blinds|Kitchen scales|Books|Printer paper|Ladder|Water filter", "Плочки|Тръби и фитинги|Боя|Лампа за антрето|Дъбови дъски|Винтове и панти|Пералня|Градински маркуч|Семена|Фолио за оранжерия|Свредла|Лепило за дърво|Работни ръкавици|Ремонт на колело|Щори|Кухненска везна|Книги|Хартия за принтер|Стълба|Филтър за вода"),
  ...pairs("Shelf|Table|Bench|Cabinet|Frame|Oak|Ash", "Рафт|Маса|Пейка|Шкаф|Рамка|Дъб|Ясен"),
};
const comma = (n: string) => n.replace(".", ",");
const SHAPES: [RegExp, (...m: string[]) => string][] = [
  [/^Sown in (\w+), planted out in (\w+); wants (full sun|half shade)\.$/, (a, b, c) => `Сее се през ${MONTHS[a]}, изнася се през ${MONTHS[b]}; обича ${c === "full sun" ? "слънце" : "полусянка"}.`],
  [/^(.+): sown in (\w+)\.$/, (a, b) => `${NAMES[a]}: сее се през ${MONTHS[b]}.`],
  [/^For (\d) people, about (\d+) minutes\.$/, (a, b) => `За ${a} души, около ${b} минути.`],
  [/^(.+) takes about (\d+) minutes\.$/, (a, b) => `${NAMES[a]}: около ${b} минути.`],
  [/^Electricity in (\w+)$/, (a) => `Токът през ${MONTHS[a]}`],
  [/^(\d+) kWh, (with the heater on|without the heater)\.$/, (a, b) => `${a} kWh, ${b.startsWith("without") ? "без печката" : "с печката"}.`],
  [/^(\d+) kWh were used in (\w+)\.$/, (a, b) => `През ${MONTHS[b]} са изхарчени ${a} kWh.`],
  [/^(\d+) km away; (a day is enough|worth a night)\.$/, (a, b) => `На ${a} км; ${b === "worth a night" ? "заслужава нощувка" : "стига един ден"}.`],
  [/^(.+) is (\d+) km away\.$/, (a, b) => `${NAMES[a]}: на ${b} км оттук.`],
  [/^Invoice (\d+): (.+)$/, (a, b) => `Фактура ${a}: ${NAMES[b]}`],
  [/^([\d.]+), paid in (\w+)\.$/, (a, b) => `${comma(a)}, платена през ${MONTHS[b]}.`],
  [/^Invoice (\d+) was ([\d.]+)\.$/, (a, b) => `Фактура ${a} е за ${comma(b)}.`],
  [/^Order (\d+): (\w+)$/, (a, b) => `Поръчка ${a}: ${NAMES[b]}`],
  [/^(Oak|Ash), (\d+), (delivered|in the workshop now)\.$/, (a, b, c) => `${NAMES[a]}, ${b}, ${c === "delivered" ? "предадена" : "сега е в работилницата"}.`],
  [/^Order (\d+) is (\d+)\.$/, (a, b) => `Поръчка ${a} е за ${b}.`],
];

/** One sentence of the wiki in Bulgarian, or as it came. */
export function wikiBg(text: string): string {
  if (Object.prototype.hasOwnProperty.call(SAID, text)) return SAID[text];
  if (Object.prototype.hasOwnProperty.call(NAMES, text)) return NAMES[text];
  for (const [shape, say] of SHAPES) { const m = shape.exec(text); if (m) return say(...m.slice(1)); }
  if (!text.includes("\n")) return text;
  return text.split("\n").map((line) => { const m = /^((?:[ +-](?:#+ |- )|#+ |- |[ +](?=\S))?)(.*?)( \((?:supported|confirmed)\))?$/.exec(line); return m ? `${m[1]}${wikiBg(m[2])}${(m[3] ?? "").replace("supported", "пише в документите").replace("confirmed", "потвърдено")}` : line; }).join("\n");
}
/** A page as the pretend box keeps it. Whose it is stays: that is an account's name, and the app asks by it. */
export const leafBg = (one: Leaf): Leaf => ({ ...one, title: one.title === "Mira" ? "Мира" : wikiBg(one.title), about: wikiBg(one.about), text: one.text && wikiBg(one.text), facts: one.facts.map((f) => ({ ...f, text: wikiBg(f.text) })) });

const deep = (value: unknown): unknown => typeof value === "string" ? wikiBg(value) : Array.isArray(value) ? value.map(deep) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, deep(v)])) : value;
/** The same box, answering in Bulgarian. What is streamed goes through as it is: it carries counts, not sentences. */
export const inBulgarian = (box: AppBox): AppBox => async (ask) => {
  const answer = await box(ask);
  if (!answer || !/json/.test(answer.headers.get("content-type") ?? "")) return answer;
  return json(deep(await answer.json()), answer.status);
};
