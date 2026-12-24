/** A made-up household and its workshop, as the pretend box's wiki tells it (TASK-3907). Everything here is invented. */
export interface Fact { slug: string; text: string; sure: number; status?: "supported" | "proposed" | "contested"; by?: { by: string; via?: string }; from?: string }
export interface Leaf {
  path: string; title: string; type: string; domain: string; owner: string; about: string; text?: string;
  facts: Fact[]; sources: string[]; links: string[]; days: number; privacy?: string; confirmed?: boolean; recheck?: string;
}

export const PEOPLE = { home: "Mira", work: "Stefan", garden: "Mira", travel: "Stefan" } as const;
const page = (path: string, title: string, type: string, domain: keyof typeof PEOPLE, about: string, sources: string[], links: string[], days: number, facts: Fact[], more: Partial<Leaf> = {}): Leaf =>
  ({ path, title, type, domain, owner: PEOPLE[domain], about, sources, links, days, facts, ...more });

const WRITTEN: Leaf[] = [
  page("contracts/lease.md", "Lease of the flat on Linden Street", "entity", "home", "The flat is rented until 31 August 2027 for 640 a month, with a deposit of 1,200.", ["Documents/lease.pdf"], ["people/landlord.md", "places/flat.md", "decisions/keep-the-tiles.md"], 0.1, [
    { slug: "ends", text: "The lease ends on 31 August 2027.", sure: 0.98, by: { by: "owner" }, from: "Documents/lease.pdf" },
    { slug: "rent", text: "The rent is 640 a month, paid by the 5th.", sure: 0.96, from: "Documents/lease.pdf" },
    { slug: "deposit", text: "The deposit is 1,200 and comes back within 14 days after the flat is handed over.", sure: 0.95, from: "Documents/lease.pdf" },
    { slug: "notice", text: "Either side may end it with two months' notice in writing.", sure: 0.93, from: "Documents/lease.pdf" },
    { slug: "pets", text: "One small pet is allowed.", sure: 0.55, status: "contested", from: "Documents/lease.pdf" },
  ], { confirmed: true, privacy: "confidential", recheck: "2027-05-01", text: "Notice given after the 5th counts from the next month. Damage is taken from the deposit only when both sides have written it down." }),
  page("people/landlord.md", "Petar Kolev, landlord", "entity", "home", "He owns the flat on Linden Street and answers best in the evening.", ["Documents/lease.pdf"], ["contracts/lease.md", "places/flat.md"], 6, [
    { slug: "calls", text: "He prefers a call after 18:00.", sure: 0.82, from: "Documents/lease.pdf" },
    { slug: "repairs", text: "He pays for repairs of pipes and wiring.", sure: 0.9, from: "Documents/lease.pdf" },
  ]),
  page("places/flat.md", "The flat on Linden Street", "entity", "home", "Two rooms on the third floor, 68 m², with a bathroom done anew in June.", ["Documents/lease.pdf", "Documents/Invoices/invoice-018.pdf"], ["contracts/lease.md", "projects/bathroom.md", "metrics/power.md"], 2, [
    { slug: "size", text: "The flat is 68 m² on the third floor.", sure: 0.94, from: "Documents/lease.pdf" },
    { slug: "meter", text: "The water meter stands behind the bathroom door.", sure: 0.71, from: "Documents/Invoices/invoice-018.pdf" },
  ]),
  page("projects/bathroom.md", "The new bathroom", "synthesis", "home", "Finished in June: new tiles, new pipes, 2,340 in all.", ["Documents/Invoices/invoice-018.pdf", "Documents/Invoices/invoice-021.pdf"], ["places/flat.md", "suppliers/tile-yard.md", "decisions/keep-the-tiles.md"], 1.2, [
    { slug: "cost", text: "The bathroom cost 2,340 in all.", sure: 0.88, from: "Documents/Invoices/invoice-021.pdf" },
    { slug: "tiles", text: "14 m² of floor tiles, 412.80, paid on 6 June.", sure: 0.97, from: "Documents/Invoices/invoice-018.pdf" },
    { slug: "warranty", text: "The work is under warranty for two years.", sure: 0.86, by: { by: "owner", via: "assistant" }, from: "Documents/Invoices/invoice-021.pdf" },
  ]),
  page("suppliers/tile-yard.md", "The Tile Yard", "entity", "home", "The shop the bathroom tiles came from. It keeps the batch number for a year.", ["Documents/Invoices/invoice-018.pdf"], ["projects/bathroom.md"], 9, [{ slug: "batch", text: "Our tiles are batch 7-114.", sure: 0.91, from: "Documents/Invoices/invoice-018.pdf" }]),
  page("decisions/keep-the-tiles.md", "Keep the old tiles in the hall", "decision", "home", "Decided in May: the hall keeps its old tiles, because the lease asks for them back.", ["Documents/lease.pdf"], ["contracts/lease.md", "projects/bathroom.md"], 16, [{ slug: "why", text: "The hall tiles belong to the flat and may not be taken out.", sure: 0.84, from: "Documents/lease.pdf" }]),
  page("contracts/internet.md", "Internet at home", "entity", "home", "200 Mbit for 18.90 a month, free to leave after 14 February 2027.", ["Documents/internet-contract.pdf"], ["places/flat.md", "metrics/monthly-costs.md"], 0.4, [
    { slug: "price", text: "It costs 18.90 a month.", sure: 0.95, from: "Documents/internet-contract.pdf" },
    { slug: "until", text: "It can be ended from 14 February 2027.", sure: 0.92, from: "Documents/internet-contract.pdf" },
  ]),
  page("contracts/insurance.md", "Home insurance", "entity", "home", "Fire, water and theft, 96 a year, renewed every October.", ["Documents/insurance.pdf"], ["places/flat.md", "metrics/monthly-costs.md"], 4, [
    { slug: "price", text: "It costs 96 a year.", sure: 0.93, from: "Documents/insurance.pdf" },
    { slug: "claim", text: "Damage has to be reported within three days.", sure: 0.9, by: { by: "owner" }, from: "Documents/insurance.pdf" },
  ], { confirmed: true }),
  page("metrics/power.md", "Electricity, month by month", "metric", "home", "About 212 kWh a month; the heater is a third of it.", ["Documents/Invoices/power-2026.csv"], ["places/flat.md", "metrics/monthly-costs.md"], 11, [{ slug: "average", text: "The flat uses 212 kWh a month on average.", sure: 0.89, from: "Documents/Invoices/power-2026.csv" }]),
  page("metrics/monthly-costs.md", "What a month costs", "synthesis", "home", "Rent, power, internet and insurance come to about 740 a month.", ["Documents/lease.pdf", "Documents/internet-contract.pdf", "Documents/insurance.pdf"], ["contracts/lease.md", "contracts/internet.md", "contracts/insurance.md", "metrics/power.md"], 3, [{ slug: "sum", text: "Fixed costs are about 740 a month.", sure: 0.78, from: "Documents/lease.pdf" }]),
  page("people/mira.md", "Mira", "entity", "home", "Asked twice for the soup recipe. Her birthday is on 11 March.", ["Documents/notes.md"], ["recipes/soup.md", "places/station-house.md"], 0.7, [
    { slug: "birthday", text: "Her birthday is on 11 March.", sure: 0.97, by: { by: "owner" }, from: "Documents/notes.md" },
    { slug: "likes", text: "She likes the station house more than the coast.", sure: 0.68, from: "Documents/trip-ideas.txt" },
  ], { confirmed: true }),
  page("recipes/soup.md", "Lentil soup", "howto", "home", "The one everybody asks for: red lentils, carrots, a spoon of vinegar at the end.", ["Documents/Recipes/soup.md"], ["people/mira.md"], 21, [{ slug: "vinegar", text: "The vinegar goes in after the pot is off the heat.", sure: 0.9, from: "Documents/Recipes/soup.md" }]),
  page("recipes/flatbread.md", "Flatbread", "howto", "home", "500 g flour, 300 ml water, an hour's rest, two minutes a side.", ["Documents/Recipes/flatbread.md"], ["recipes/soup.md"], 24, [{ slug: "rest", text: "The dough rests for an hour.", sure: 0.94, from: "Documents/Recipes/flatbread.md" }]),
  page("places/station-house.md", "The station house by the lake", "entity", "travel", "Two rooms in the old station, 40 minutes from the lake, open from April to October.", ["Documents/trip-ideas.txt"], ["places/old-railway.md", "people/mira.md"], 5, [
    { slug: "season", text: "It is open from April to October.", sure: 0.83, from: "Documents/trip-ideas.txt" },
    { slug: "price", text: "A night costs 44 for two.", sure: 0.61, status: "proposed", from: "Documents/trip-ideas.txt" },
  ]),
  page("places/old-railway.md", "The old railway", "concept", "travel", "A narrow line with four trains a day. Tickets are sold on the train.", ["Documents/trip-ideas.txt"], ["places/station-house.md"], 13, [{ slug: "trains", text: "Four trains a day run in each direction.", sure: 0.76, from: "Documents/trip-ideas.txt" }]),
  page("projects/greenhouse.md", "The greenhouse", "entity", "garden", "Waters itself at 07:00 when the soil is dry, and opens its window above 27.5 °C.", ["Projects/garden-planner/config.yaml"], ["plants/tomatoes.md", "plants/basil.md", "howto/water-the-greenhouse.md"], 0.2, [
    { slug: "water", text: "It waters at 07:00 when the soil is under 30%.", sure: 0.97, from: "Projects/garden-planner/config.yaml" },
    { slug: "window", text: "The window opens above 27.5 °C.", sure: 0.58, status: "contested", from: "Projects/garden-planner/config.yaml" },
  ]),
  page("howto/water-the-greenhouse.md", "Water the greenhouse by hand", "howto", "garden", "The tap is behind the left bench; ten minutes are enough.", ["Projects/garden-planner/README.md"], ["projects/greenhouse.md"], 8, [{ slug: "minutes", text: "Ten minutes of water are enough for both beds.", sure: 0.87, from: "Projects/garden-planner/README.md" }]),
  page("work/workshop.md", "The workshop", "entity", "work", "Rented by the month since spring. Open on weekdays, 9 to 17.", ["Documents/workshop.docx"], ["work/orders.md", "suppliers/timber.md", "decisions/no-weekend-work.md"], 2.4, [
    { slug: "hours", text: "It is open from 9 to 17 on weekdays.", sure: 0.92, from: "Documents/workshop.docx" },
    { slug: "rent", text: "The workshop costs 210 a month.", sure: 0.9, from: "Documents/workshop.docx" },
  ]),
  page("work/orders.md", "Orders this year", "metric", "work", "31 orders so far, most of them shelves; the largest was 1,860.", ["Documents/Invoices/orders-2026.csv"], ["work/workshop.md", "suppliers/timber.md"], 0.9, [{ slug: "count", text: "There were 31 orders by the end of November.", sure: 0.86, from: "Documents/Invoices/orders-2026.csv" }]),
  page("suppliers/timber.md", "Timber from the sawmill", "entity", "work", "Oak and ash, brought every second Tuesday. Payment within 30 days.", ["Documents/Invoices/invoice-024.pdf"], ["work/workshop.md", "work/orders.md"], 7, [{ slug: "terms", text: "The sawmill wants its money within 30 days.", sure: 0.94, from: "Documents/Invoices/invoice-024.pdf" }]),
  page("decisions/no-weekend-work.md", "No orders for the weekend", "decision", "work", "Decided in September: nothing is promised for a Saturday.", ["Documents/notes.md"], ["work/workshop.md"], 30, [{ slug: "since", text: "Since 1 September no order is promised for a weekend.", sure: 0.8, from: "Documents/notes.md" }]),
];

const PLANTS = ["Tomatoes", "Basil", "Peppers", "Cucumbers", "Strawberries", "Mint", "Rosemary", "Thyme", "Parsley", "Dill", "Lettuce", "Spinach", "Radishes", "Carrots", "Beans", "Peas", "Garlic", "Onions", "Sunflowers", "Lavender", "Marigolds", "Roses", "Raspberries", "Rhubarb"];
const DISHES = ["Stuffed peppers", "Bean stew", "Potato salad", "Apple cake", "Plum jam", "Pickled cucumbers", "Tomato sauce", "Rice pudding", "Cheese pie", "Pumpkin soup", "Fish with lemon", "Walnut bread", "Yoghurt soup", "Quince jelly"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const PLACES = ["The lake", "The coast in September", "The monastery road", "The waterfall", "The market town", "The mountain hut", "The cave", "The vineyard", "The river camp", "The old bridge", "The lighthouse", "The rose valley"];
const GOODS = ["Tiles", "Pipes and fittings", "Paint", "Lamp for the hall", "Oak boards", "Screws and hinges", "Washing machine", "Garden hose", "Seeds", "Greenhouse film", "Drill bits", "Wood glue", "Work gloves", "Bicycle repair", "Window blinds", "Kitchen scales", "Books", "Printer paper", "Ladder", "Water filter"];
const slug = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

const LISTED: Leaf[] = [
  ...PLANTS.map((name, i) => page(`plants/${slug(name)}.md`, name, "entity", "garden", `Sown in ${MONTHS[(i % 4) + 1]}, planted out in ${MONTHS[(i % 3) + 3]}; ${i % 2 ? "wants half shade" : "wants full sun"}.`, ["Projects/garden-planner/plants.md"], ["projects/greenhouse.md", `plants/${slug(PLANTS[(i + 1) % PLANTS.length])}.md`], 12 + i, [{ slug: "sown", text: `${name}: sown in ${MONTHS[(i % 4) + 1]}.`, sure: 0.85, from: "Projects/garden-planner/plants.md" }])),
  ...DISHES.map((name, i) => page(`recipes/${slug(name)}.md`, name, "howto", "home", `For ${2 + (i % 4)} people, about ${25 + i * 5} minutes.`, [`Documents/Recipes/${slug(name)}.md`], ["recipes/soup.md", ...(i < 7 ? [`plants/${slug(PLANTS[i])}.md`] : [])], 26 + i, [{ slug: "time", text: `${name} takes about ${25 + i * 5} minutes.`, sure: 0.88, from: `Documents/Recipes/${slug(name)}.md` }])),
  ...MONTHS.slice(0, 11).map((month, i) => page(`metrics/power-${slug(month)}.md`, `Electricity in ${month}`, "metric", "home", `${238 - Math.round(60 * Math.sin((i / 11) * Math.PI))} kWh, ${i < 3 || i > 8 ? "with the heater on" : "without the heater"}.`, ["Documents/Invoices/power-2026.csv"], ["metrics/power.md"], 14 + (11 - i) * 9, [{ slug: "used", text: `${238 - Math.round(60 * Math.sin((i / 11) * Math.PI))} kWh were used in ${month}.`, sure: 0.92, from: "Documents/Invoices/power-2026.csv" }])),
  ...PLACES.map((name, i) => page(`places/${slug(name)}.md`, name, "entity", "travel", `${40 + i * 25} km away; ${i % 3 ? "a day is enough" : "worth a night"}.`, ["Documents/trip-ideas.txt"], ["places/old-railway.md", `places/${slug(PLACES[(i + 1) % PLACES.length])}.md`], 18 + i * 2, [{ slug: "far", text: `${name} is ${40 + i * 25} km away.`, sure: 0.74, from: "Documents/trip-ideas.txt" }])),
  ...GOODS.map((name, i) => page(`invoices/${String(i + 18).padStart(3, "0")}-${slug(name)}.md`, `Invoice ${String(i + 18).padStart(3, "0")}: ${name}`, "source", i % 3 === 1 ? "work" : "home", `${(38 + i * 27.4).toFixed(2)}, paid in ${MONTHS[(5 + i) % 12]}.`, [`Documents/Invoices/invoice-${String(i + 18).padStart(3, "0")}.pdf`], [i < 4 ? "projects/bathroom.md" : i % 3 === 1 ? "work/workshop.md" : "metrics/monthly-costs.md"], 10 + i * 4, [{ slug: "paid", text: `Invoice ${String(i + 18).padStart(3, "0")} was ${(38 + i * 27.4).toFixed(2)}.`, sure: 0.96, from: `Documents/Invoices/invoice-${String(i + 18).padStart(3, "0")}.pdf` }])),
  ...Array.from({ length: 31 }, (_, i) => page(`work/order-${String(i + 1).padStart(2, "0")}.md`, `Order ${String(i + 1).padStart(2, "0")}: ${["Shelf", "Table", "Bench", "Cabinet", "Frame"][i % 5]}`, "source", "work", `${["Oak", "Ash"][i % 2]}, ${120 + i * 58}, ${i < 27 ? "delivered" : "in the workshop now"}.`, ["Documents/Invoices/orders-2026.csv"], ["work/orders.md", ...(i % 6 === 0 ? ["suppliers/timber.md"] : [])], 5 + (31 - i) * 5, [{ slug: "price", text: `Order ${i + 1} is ${120 + i * 58}.`, sure: 0.93, from: "Documents/Invoices/orders-2026.csv" }])),
  page("notes/things-to-ask.md", "Things to ask one day", "concept", "home", "Loose notes that belong to nothing else yet.", ["Documents/notes.md"], [], 40, [{ slug: "count", text: "There are four open questions in the notes.", sure: 0.5, status: "proposed", from: "Documents/notes.md" }]),
];

export const LEAVES: readonly Leaf[] = [...WRITTEN, ...LISTED];
