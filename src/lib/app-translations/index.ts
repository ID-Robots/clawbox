import { tables } from "./words";
import { clawkeepWords } from "./clawkeep";
import { storeWords } from "./store";
import { filesWords } from "./files";
import { memoryWords } from "./memory";
import { screensWords } from "./screens";
import { codingWords } from "./coding";

export const APP_WORDS = [clawkeepWords, storeWords, filesWords, memoryWords, screensWords, codingWords] as const;
export const appTranslations = tables(APP_WORDS);
