import { words } from "./words";

/** What the box says inside our Android app where the usual sentence names a plan to buy (src/lib/clawbox-app.ts). */
export const clawboxAppWords = words({
  "inApp.accountNotActive": ["This ClawBox AI account is not active yet, so it cannot be used on this box.", "Този ClawBox AI акаунт още не е активен и не може да се ползва на тази кутия."],
  "inApp.planEnded": ["ClawKeep cloud backups and Remote Desktop are locked, but your ClawBox keeps working with the local model.", "Облачните копия с ClawKeep и Remote Desktop са заключени, но ClawBox продължава да работи с локалния модел."],
  "inApp.backupNoSpace": ["Your ClawKeep space is full. Delete some copies to make room.", "Мястото ви в ClawKeep е пълно. Изтрийте някои копия, за да се освободи място."],
  "inApp.backupNoRoomFor": ["This backup needs {needed}, but only {free} of your {quota} is free, so nothing was sent. Copies beyond the number you keep may have been removed to make room; the newest ones and protected copies stay. Delete copies you no longer need, then try again.", "Това копие иска {needed}, а от вашите {quota} са свободни само {free}, затова нищо не е изпратено. Копията над броя, който пазите, може да са махнати, за да се освободи място; най-новите и защитените остават. Изтрийте копия, които вече не ви трябват, и опитайте пак."],
  "inApp.backupTooLarge": ["This backup is {needed}, more than your whole plan holds ({quota}). Nothing was sent and your earlier copies are untouched. Deleting copies does not help here.", "Това копие е {needed}, повече от целия ви план ({quota}). Нищо не е изпратено и старите копия са непокътнати. Триенето на копия не помага."],
}, {});
