import { tables } from "./words";
import { clawkeepWords } from "./clawkeep";
import { storeWords } from "./store";
import { filesWords } from "./files";
import { screenshotWords } from "./screenshot";
import { memoryWords } from "./memory";
import { primeRadiantWords } from "./prime-radiant";
import { screensWords } from "./screens";
import { codingWords } from "./coding";
import { clawboxAppWords } from "./clawbox-app";

export const APP_WORDS = [clawkeepWords, storeWords, filesWords, screenshotWords, memoryWords, primeRadiantWords, screensWords, codingWords, clawboxAppWords] as const;
export const appTranslations = tables(APP_WORDS);
