/**
 * "Close the call", heard by the page itself in the owner's finished sentence,
 * so the call ends in a moment and not after an agent's turn.
 *
 * STRICT ON PURPOSE. The whole of what was said has to be the request, with
 * nothing around it but courtesies ("okay, thank you, hang up please"). A bare
 * goodbye is none, neither is a sentence that only mentions one ("the mail says
 * hang up", "don't end the call", "end the call with John"). Whatever is said
 * any other way goes to the assistant, which has the `call_end` tool for it.
 * "Pause the call" (TASK-4112) is heard by the same rules, and has `call_pause`;
 * "stop sharing" (TASK-4113) too, and has `call_screen`.
 *
 * One entry per language of the interface, tried all together: people do not
 * speak the language their screen is in. A word or two is often written down in
 * the letters of another language ("Izčekaj malo", パーズ; measured on a board):
 * for a pause those are here too, where they can mean nothing else.
 */

interface Phrases {
  /** Said around a request, or as a sentence of its own beside one. Never enough alone. */
  polite: string;
  request: string;
  /** The same for a pause. "Wait" by itself is none: it is said to a voice that talks on. Nor is "one minute": it answers "for how long?". */
  pause: string;
  /** The same for the end of a shared screen. No sentence here starts one: that takes a press. */
  share: string;
}

const PHRASES: readonly Phrases[] = [
  { // English
    polite: "ok|okay|alright|all right|right|so|well|yes|yeah|now|please|hey|hi|thanks|thank you|thanks a lot|thank you very much|great|good|perfect|bye|goodbye|good night|see you|see you later|that's all|that is all|that's it|we're done|i'm done|for me|immediately",
    request: "(?:(?:can|could|will|would) you (?:please |now |just )*|you can (?:please |now |just )*|i want (?:you )?to |i(?:'d| would) like (?:you )?to |let's |go ahead and )?(?:(?:(?:end|finish|stop|terminate|disconnect|drop|cut|hang up) (?:(?:the|this|our|my) )?|close (?:the|this|our|my) )(?:(?:(?:phone|voice) )?call|conversation)|(?:close|hang up) the phone|hang up)",
    pause: "(?:(?:can|could|will|would) (?:you|we) (?:please |now |just )*|you can (?:please |now |just )*|i want (?:you )?to |i(?:'d| would) like (?:you )?to |i need (?:you )?to |let's |let us |go ahead and |just )?(?:pause(?: (?:(?:the|this|our|my) )?(?:(?:(?:phone|voice) )?call|conversation))?|(?:put|place) (?:(?:the|this|our|my) (?:(?:(?:phone|voice) )?call|conversation)|us|me) on (?:pause|hold)|hold (?:the line|(?:the|this|our|my) call)|(?:take|have) a (?:short |quick |little )?(?:break|pause)|(?:wait|hold on|hang on|hold|give me|give us)(?: for)?(?: just)? (?:a|one|two|five|a few|a couple of) (?:little |quick )?(?:moment|second|sec|minute|min|bit|while)s?|(?:hold|hang) on)(?: for (?:just )?(?:a|one|two|five|a few|a couple of) (?:little )?(?:moment|second|sec|minute|min|bit|while)s?)?|(?:just )?(?:a|one) moment|(?:just a|(?:just )?one) (?:second|sec)|just a minute",
    share: "(?:(?:can|could|will|would) (?:you|we) (?:please |now |just )*|you can (?:please |now |just )*|i want (?:you )?to |i(?:'d| would) like (?:you )?to |let's |let us |go ahead and |just )?(?:(?:stop|end|finish|quit|cancel) (?:(?:the|this|my|our) )?(?:(?:screen|window|tab) ?)?(?:sharing|share)(?: (?:(?:the|this|my|our) )?(?:screen|window|tab|desktop))?(?: with you)?|(?:turn|switch) off (?:(?:the|my) )?(?:screen ?)?(?:sharing|share)|(?:turn|switch) (?:(?:the|my) )?(?:screen ?)?(?:sharing|share) off|stop (?:showing (?:you )?|looking at |watching )(?:my|the) screen|(?:don't|do not) (?:share|look at) (?:my|the) screen any ?more)",
  },
  { // Bulgarian
    polite: "добре|окей|ок|ясно|да|хайде|айде|е|ами|така|моля|моля те|моля ви|благодаря|благодаря ти|благодаря ви|мерси|супер|чудесно|чао|довиждане|лека нощ|сега|веднага|вече|това е|това беше|това е всичко|това беше всичко|готово|готови сме|mo[lr](?:j|y)?a|fora",
    request: "(?:(?:можеш ли|може ли|можете ли|искам|бих искал|бих искала|нека) (?:моля )?(?:да )?|можеш да |можете да )?(?:(?:затвори|затворете|затваряй|затвориш|затворите|затворим|затваряме|приключи|приключете|приключвай|приключиш|приключите|приключим|приключваме|прекрати|прекратете|прекратиш|прекратите|прекратим|прекъсни|прекъснете|прекъснеш|прекъснете|прекъснем|спри|спрете|спреш|спрем|край на|сложи край на) (?:(?:този|тоя|това|текущия|текущото) )?(?:разговор|разговора|разговорът|обаждане|обаждането|повикване|повикването)|(?:затвори|затворете|затваряй|затвориш|затворите) (?:телефона|слушалката))",
    pause: "(?:(?:можеш ли|може ли|можете ли|можем ли|искам|бих искал|бих искала|нека|трябва) (?:моля )?(?:да )?|можеш да |можете да |да )?(?:(?:(?:направи|направете|направиш|направите|направим|правим|дай|дайте|вземем) )?(?:(?:една|малка|кратка|малко) )*пауз[ау](?: (?:на|в) (?:този |тоя |нашия )?(?:разговор|разговора|обаждането|повикването))?|(?:сложи|сложете|сложиш|сложите|сложим|слагай|постави|поставете|поставиш|поставите|поставим|пусни|пуснете|пуснеш|пуснем|остави|оставиш|оставим) (?:(?:(?:този|тоя|това) )?(?:разговор|разговора|обаждане|обаждането|повикването) |ме |ни )?на (?:пауз[ау]|изчакване)|(?:паузирай|паузирайте|паузираш|паузирате|паузираме)(?: (?:(?:този|тоя|това) )?(?:разговор|разговора|обаждането|повикването))?|(?:изчакай|изчакайте|изчакаш|изчакате|изчакаме|почакай|почакайте|почакаш|почакате|чакай|чакайте|задръж|задръжте)(?: ме| ни)? (?:само )?(?:за )?(?:(?:една |две |пет |няколко )?(?:секунда|секунди|секундичка|минута|минути|минутка|минутки)|(?:един )?(?:момент|миг)|малко|мъничко|малко време))(?: за (?:малко|момент|(?:една |няколко |пет )?(?:секунда|секунди|минута|минути|минутка)))?|(?:само )?един (?:момент|миг)|(?:само )?(?:една )?(?:секундичка|минутка)|(?:само )?една секунда|pauza|i[sšz]č[ae]k[ae]j(?:te)?(?: me)? mal[ck]?o",
    share: "(?:(?:можеш ли|може ли|можете ли|можем ли|искам|бих искал|бих искала|нека) (?:моля )?(?:да )?|можеш да |можете да |да )?(?:(?:спри|спрете|спреш|спра|спрем|спирай|спираме|прекрати|прекратете|прекратиш|прекратя|прекратим|прекъсни|прекъснете|прекъсна|изключи|изключете|изключиш|изключа|изключим|приключи|приключете|край на|сложи край на) (?:със? )?споделяне(?:то)?(?: на (?:моя |моят )?(?:екран|екрана|прозорец|прозореца|раздела)(?: ми)?)?|(?:спри|спрете|спреш|спра|спрем|спирай|спираме) (?:да )?(?:споделяш|споделяте|споделям|споделяме|показвам|показваме|гледаш|гледате)(?: (?:ми )?(?:моя )?(?:екран|екрана|прозореца|раздела)(?: ми)?)?|не (?:споделяй|споделяйте|гледай|гледайте) (?:повече )?(?:екрана|екрана ми|моя екран)(?: повече)?)|spri (?:spodel[jy]?an[ei]to|da spodel[jy]?a[mšs]h?)(?: (?:na )?ekrana)?",
  },
  { // German
    polite: "ok|okay|gut|also|ja|jetzt|sofort|bitte|danke|danke schön|vielen dank|super|prima|perfekt|tschüss|tschüs|auf wiederhören|auf wiedersehen|gute nacht|das war's|das war alles|das ist alles|mal",
    request: "leg(?:e|en sie)? (?:bitte |jetzt |mal )*auf|auflegen|(?:kannst du|könntest du|können sie|könnten sie|du kannst|sie können|ich möchte|ich will|lass uns) (?:bitte |jetzt )*(?:auflegen|(?:den anruf|das gespräch|das telefonat|die unterhaltung) (?:bitte |jetzt )*(?:beenden|schließen))|(?:beende|beenden sie|schließe|schließ|schließen sie|stoppe|stopp) (?:bitte |jetzt )*(?:den|diesen|das|dieses|die|diese) (?:anruf|gespräch|telefonat|unterhaltung)|(?:den |das |die )?(?:anruf|gespräch|telefonat|unterhaltung) (?:bitte |jetzt )*beenden",
    pause: "(?:(?:kannst du|könntest du|können sie|könnten sie|können wir|könnten wir|du kannst|sie können|ich möchte|ich will|lass uns|wir machen|machen wir|mach|mache|machen sie|bitte) )?(?:bitte |jetzt |mal |kurz |doch )*(?:(?:eine )?(?:kurze |kleine )?pause(?: (?:machen|einlegen))?|(?:(?:den|diesen|das|dieses|die|diese) (?:anruf|gespräch|telefonat|unterhaltung) )?(?:bitte |jetzt |mal |kurz )*(?:pausieren|pausiere|unterbrechen|anhalten|auf pause (?:setzen|stellen|legen))|(?:pausiere|pausier|pausieren sie|unterbrich|unterbrechen sie) (?:bitte |jetzt |mal |kurz )*(?:den|diesen|das|dieses|die|diese) (?:anruf|gespräch|telefonat|unterhaltung)|(?:setz|setze|setzen sie|stell|stelle|stellen sie|leg|lege) (?:bitte |jetzt |mal |kurz )*(?:den|diesen|das|dieses|die|diese) (?:anruf|gespräch|telefonat|unterhaltung) (?:bitte |jetzt |mal |kurz )*auf pause|(?:warte|wart|warten sie|warten|bleib dran|bleiben sie dran) (?:bitte |mal )*(?:kurz|(?:einen|nen) (?:kurzen |kleinen )?(?:moment|augenblick)|(?:eine|ne|zwei|fünf|ein paar) (?:kleine )?(?:sekunde|sekunden|minute|minuten)|ein bisschen|ein wenig)|(?:einen|nen) (?:kurzen |kleinen )?(?:moment|augenblick)(?: warten)?|(?:eine|ne) sekunde|(?:eine|ne) (?:sekunde|minute) warten|(?:moment|augenblick) bitte)",
    share: "(?:hör|höre|hören sie) (?:bitte |jetzt |mal )*auf (?:(?:den|meinen) (?:bildschirm|tab) zu teilen|zu teilen)|(?:kannst du|könntest du|können sie|könnten sie|können wir|du kannst|sie können|ich möchte|ich will|lass uns|bitte) ?(?:bitte |jetzt |mal )*(?:das teilen|die (?:bildschirm)?freigabe|die bildschirmübertragung|das screensharing) (?:bitte |jetzt )*(?:beenden|stoppen|ausschalten)|(?:beende|beenden sie|stopp|stoppe|stoppen sie) (?:bitte |jetzt )*(?:das teilen|die (?:bildschirm)?freigabe|die bildschirmübertragung|das screensharing|das bildschirmteilen)(?: (?:des|meines) bildschirms)?|(?:das teilen|teilen|(?:die )?(?:bildschirm)?freigabe|(?:die )?bildschirmübertragung|(?:das )?screensharing) (?:bitte |jetzt )*(?:beenden|stoppen)|(?:den|meinen) bildschirm nicht mehr teilen|teile? (?:den|meinen) bildschirm nicht mehr",
  },
  { // Spanish
    polite: "ok|okay|vale|bien|bueno|muy bien|sí|ya|ahora|ahora mismo|por favor|gracias|muchas gracias|perfecto|adiós|chao|chau|hasta luego|buenas noches|eso es todo|es todo",
    request: "(?:puedes |podrías |puede |podría |quiero |quisiera |vamos a )?(?:cuelga|cuelgue|colgar|(?:cuelga|cuelgue|colgar|termina|termine|terminar|finaliza|finalice|finalizar|acaba|acabe|acabar|corta|corte|cortar|cierra|cierre|cerrar) (?:la|esta) (?:llamada|conversación)|(?:cuelga|cuelgue|colgar) el teléfono)",
    pause: "(?:(?:puedes|podrías|puede|podría|podemos|quiero|quisiera|vamos a|necesito) )?(?:(?:(?:haz|haga|hacer|hagamos|hacemos) )?(?:una )?(?:pequeña |breve )?pausa|(?:pausa|pause|pausar|pon|ponga|poner|pongamos) (?:la|esta) (?:llamada|conversación)(?: en (?:pausa|espera))?|(?:pon|ponga|poner)(?:me)? en (?:pausa|espera)(?: (?:la|esta) (?:llamada|conversación))?|(?:espera|espere|esperar|espérame|aguarda|dame|deme) (?:(?:un|unos|una|dos|cinco) (?:momento|momentito|minuto|minutito|segundo|segundito|poco|rato|momentos|minutos|segundos))|(?:solo )?un (?:momento|momentito|segundo))",
    share: "(?:(?:puedes|podrías|puede|podría|podemos|quiero|quisiera|vamos a) )?(?:(?:deja|deje|dejar|para|pare|parar) de (?:compartir|mostrar)(?: (?:la|mi) (?:pantalla|ventana|pestaña))?|(?:detén|detenga|detener|termina|termine|terminar|finaliza|finalizar|corta|cortar|para|parar|desactiva|desactivar) (?:la|el) (?:compartición|uso compartido|pantalla compartida)(?: de (?:la |mi )?pantalla)?|no compartas más (?:la|mi) pantalla)",
  },
  { // French
    polite: "ok|okay|bon|bien|très bien|d'accord|oui|alors|maintenant|tout de suite|s'il te plaît|s'il vous plaît|stp|merci|merci beaucoup|parfait|super|au revoir|salut|bonne nuit|à bientôt|c'est tout|c'est bon",
    request: "(?:(?:peux tu|tu peux|pouvez vous|vous pouvez|pourrais tu|pourriez vous|je veux|je voudrais|j'aimerais|on peut) )?(?:raccroche|raccrochez|raccrocher|(?:raccroche|raccrochez|raccrocher) le téléphone|(?:termine|terminez|terminer|finis|finissez|finir|arrête|arrêtez|arrêter|coupe|coupez|couper|ferme|fermez|fermer|mets fin à|mettez fin à|mettre fin à) (?:l'appel|cet appel|la conversation|cette conversation))",
    pause: "(?:(?:peux tu|tu peux|pouvez vous|vous pouvez|pourrais tu|pourriez vous|on peut|peut on|je veux|je voudrais|j'aimerais|il faut) )?(?:(?:(?:fais|faites|faire|faisons|on fait) )?(?:une )?(?:petite |courte )?pause|(?:mets|mettez|mettre|mettons) (?:(?:l'appel|cet appel|la conversation|cette conversation|moi|nous) )?en (?:pause|attente)(?: (?:l'appel|cet appel|la conversation|cette conversation))?|(?:attends|attendez|attendre|patiente|patientez|patienter|donne moi|donnez moi|laisse moi) (?:un (?:petit |tout petit )?(?:instant|moment|peu)|(?:une|deux|cinq|quelques) (?:petite )?(?:minute|minutes|seconde|secondes))|(?:juste )?un (?:petit )?(?:instant|moment)|(?:juste )?une (?:petite )?seconde)",
    share: "(?:(?:peux tu|tu peux|pouvez vous|vous pouvez|pourrais tu|pourriez vous|on peut|je veux|je voudrais|j'aimerais) )?(?:(?:arrête|arrêtez|arrêter|cesse|cesser) de (?:partager|montrer|regarder)(?: (?:l'écran|mon écran|la fenêtre|l'onglet))?|(?:arrête|arrêtez|arrêter|coupe|coupez|couper|termine|terminez|terminer|stoppe|stopper|stop) (?:le |mon )?partage(?: (?:d'écran|de l'écran|de mon écran))?|ne partage plus (?:l'écran|mon écran))",
  },
  { // Italian
    polite: "ok|okay|va bene|bene|sì|allora|adesso|ora|subito|per favore|per piacere|grazie|grazie mille|perfetto|ciao|arrivederci|buonanotte|buona notte|è tutto|questo è tutto|basta così",
    request: "(?:(?:puoi|potresti|può|potrebbe|voglio|vorrei) )?(?:riattacca|riattacchi|riattaccare|riaggancia|riagganci|riagganciare|(?:chiudi|chiuda|chiudere|termina|termini|terminare|finisci|finire|interrompi|interrompa|interrompere) (?:la|questa) (?:chiamata|telefonata|conversazione))",
    pause: "(?:(?:puoi|potresti|può|potrebbe|possiamo|voglio|vorrei) )?(?:(?:(?:fai|faccia|fare|facciamo) )?(?:una )?(?:piccola |breve )?pausa|(?:metti|metta|mettere|mettiamo) (?:(?:la|questa) (?:chiamata|telefonata|conversazione) )?in (?:pausa|attesa)(?: (?:la|questa) (?:chiamata|telefonata|conversazione))?|(?:aspetta|aspetti|aspettare|attendi|attenda|dammi|mi dia) (?:un (?:attimo|attimino|momento|momentino|minuto|minutino|secondo|po')|(?:due|cinque|qualche) (?:minuti|minuto|secondi|secondo))|(?:solo )?un (?:attimo|attimino|momento|momentino|secondo))",
    share: "(?:(?:puoi|potresti|può|potrebbe|possiamo|voglio|vorrei) )?(?:(?:smetti|smetta|smettere|smettiamo|finisci|finire|basta) (?:di )?(?:condividere|mostrare)(?: (?:lo schermo|il mio schermo|la finestra|la scheda))?|(?:interrompi|interrompa|interrompere|ferma|fermare|termina|terminare|chiudi|chiudere|disattiva|disattivare) (?:la )?condivisione(?: (?:dello schermo|del mio schermo|schermo))?|non condividere più (?:lo schermo|il mio schermo))",
  },
  { // Japanese, without its spaces
    polite: "ok|はい|うん|じゃあ|じゃ|では|それでは|それじゃ|もう|今すぐ|お願いします|お願い|ありがとう|ありがとうございます|ありがとうございました|さようなら|バイバイ|またね|おやすみ|おやすみなさい|以上です",
    request: "(?:この)?(?:電話|通話|会話)を?(?:切って|切る|終了して|終了|終えて|終わらせて|終わりにして)(?:ください|下さい|くれる|くれ|もらえますか|くれますか|いいよ)?",
    pause: "(?:(?:この)?(?:電話|通話|会話)を?)?(?:ちょっと|少し|いったん|一旦)?(?:[一1]時停止|一時中断|ポーズ|パーズ|中断|保留|休憩)(?:に)?(?:して|する|しよう|しましょう|しましょうか|したい|したいです|できる|できます|できますか)?(?:ください|下さい|おいて|くれる|くれ|もらえますか|もらえる|くれますか|くれませんか|いい|いいですか)?|(?:ちょっと|少し|少々|しばらく|一分|1分|一秒)(?:だけ|の間)?(?:待って(?:て|いて)?|お待ち)(?:ください|下さい|くれる|くれ|もらえますか|もらえる|くれますか|くれませんか|ね|よ)?",
    share: "(?:この|私の)?(?:画面|スクリーン|ウィンドウ|タブ)?(?:の|を)?(?:共有|シェア)(?:を|は)?(?:停止|終了|中止|ストップ|オフに|やめ|止め|とめ|切っ)(?:に)?(?:して|する|したい|したいです|て|る|たい|たいです)?(?:ください|下さい|くれる|くれ|もらえますか|くれますか|いいよ)?",
  },
  { // Dutch
    polite: "ok|oké|okay|goed|prima|ja|nu|meteen|alsjeblieft|alstublieft|graag|dank je|dank je wel|bedankt|dank u|perfect|dag|doei|tot ziens|tot straks|welterusten|dat was het|dat was alles|dat is alles",
    request: "hang (?:nu |maar |alsjeblieft )*op|ophangen|hang de telefoon op|(?:kun je|kan je|kunt u|je kunt|je mag|u kunt|ik wil) (?:nu |alsjeblieft )*(?:ophangen|(?:het gesprek|de oproep|dit gesprek) (?:nu )?(?:beëindigen|sluiten|stoppen))|(?:beëindig|sluit|stop|verbreek) (?:nu )?(?:het|dit|de|deze) (?:gesprek|telefoongesprek|oproep)|(?:gesprek|oproep) beëindigen",
    pause: "(?:(?:kun je|kan je|kunt u|kunnen we|je kunt|je mag|ik wil|laten we) )?(?:nu |even |alsjeblieft )*(?:(?:(?:neem|nemen|houd|houden) )?(?:even )?(?:een )?(?:korte |kleine )?(?:pauze|pauzeren)(?: nemen| houden)?|(?:pauzeer|pauzeren) (?:even )?(?:het|dit|de|deze) (?:gesprek|telefoongesprek|oproep)|(?:zet )?(?:het|dit|de|deze) (?:gesprek|telefoongesprek|oproep) (?:even |alsjeblieft )*(?:pauzeren|op pauze(?: zetten)?|in de wacht(?: zetten)?)|(?:wacht|wachten) (?:even(?:tjes)?|(?:een|één|vijf) (?:moment|momentje|ogenblik|ogenblikje|minuut|minuutje|minuten|seconde|secondje))|(?:een |één )(?:moment|momentje|ogenblik|ogenblikje|secondje)|momentje|ogenblikje)",
    share: "(?:(?:kun je|kan je|kunt u|kunnen we|je kunt|je mag|ik wil|laten we) )?(?:nu |even |alsjeblieft )*(?:(?:stop|stoppen) (?:nu |maar |alsjeblieft )*met (?:(?:het )?delen(?: van (?:het|mijn) scherm)?|(?:het|mijn) scherm (?:te )?delen|(?:het )?schermdelen)|(?:stop|beëindig|stoppen|beëindigen) (?:het delen|het schermdelen|de schermdeling)(?: van (?:het|mijn) scherm)?|(?:het delen|het schermdelen) (?:nu )?(?:stoppen|beëindigen)|deel (?:het|mijn) scherm niet meer)",
  },
  { // Swedish
    polite: "ok|okej|bra|ja|nu|genast|snälla|tack|tack så mycket|perfekt|hej då|hejdå|adjö|god natt|vi ses|det var allt|det är allt|är du snäll",
    request: "(?:(?:kan du|kan ni|du kan|du får|jag vill) (?:nu |snälla )*)?(?:lägg på|lägga på|lägg på luren|lägga på luren|(?:avsluta|avbryt|avbryta|stäng|stänga) (?:samtalet|det här samtalet))",
    pause: "(?:(?:kan du|kan ni|kan vi|du kan|du får|jag vill|låt oss|vi kan) )?(?:nu |snälla )*(?:(?:(?:ta|tar|vi tar) )?(?:en )?(?:kort |liten )?paus|pausa(?: (?:samtalet|det här samtalet))?|(?:lägg|lägga|sätt|sätta|ställ|ställa) (?:samtalet|det här samtalet|mig) (?:på paus|i vänteläge)|(?:vänta|håll) (?:lite|(?:ett|en|två|fem|några) (?:litet |liten )?(?:ögonblick|stund|minut|minuter|sekund|sekunder))|(?:bara )?ett (?:litet )?ögonblick|(?:bara )?en (?:liten )?sekund)",
    share: "(?:(?:kan du|kan ni|kan vi|du kan|du får|jag vill|låt oss|vi kan) )?(?:nu |snälla )*(?:(?:sluta|slutar) (?:att )?(?:dela|visa)(?: (?:skärmen|min skärm|fönstret|fliken))?|(?:stoppa|avsluta|avbryt|avbryta|stäng av|stänga av) (?:skärmdelningen|delningen|delning av skärmen)|dela inte (?:skärmen|min skärm) (?:längre|mer))",
  },
  { // Chinese, simplified and traditional
    polite: "ok|好|好的|好了|行|可以了|嗯|那|现在|現在|马上|馬上|请|請|谢谢|謝謝|谢谢你|謝謝你|再见|再見|拜拜|晚安|就这样|就這樣|没事了|沒事了",
    request: "(?:请|請|你可以|可以|帮我|幫我|我想|我要)?(?:(?:挂断|掛斷|结束|結束|关闭|關閉)(?:这个|這個|这次|這次)?(?:电话|電話|通话|通話|对话|對話)|挂断|掛斷|挂电话|掛電話|把(?:电话|電話)(?:挂了|掛了|挂断|掛斷|挂掉|掛掉))(?:吧|了吧)?",
    pause: "(?:请|請|你可以|可以|能不能|能|帮我|幫我|我想|我要|我们|我們|先)*(?:(?:把)?(?:这个|這個|这次|這次)?(?:电话|電話|通话|通話|对话|對話)(?:先)?(?:暂停|暫停)|(?:暂停|暫停)(?:这个|這個|这次|這次)?(?:电话|電話|通话|通話|对话|對話)?|(?:稍|稍微)?等(?:我)?(?:一下|一会儿|一會兒|一会|一會|一分钟|一分鐘|片刻)|稍等|休息一下)(?:一下|吧|一会儿|一會兒|好吗|好嗎|吗|嗎)*",
    share: "(?!.*了[吗嗎])(?:请|請|你可以|可以|能不能|能|帮我|幫我|我想|我要|我们|我們|先)*(?:(?:把)?(?:我的|这个|這個)?(?:屏幕|螢幕|荧幕|画面|畫面|窗口|視窗)?(?:的)?(?:共享|分享)(?:给|給)?(?:停止|停了|停掉|关掉|關掉|关了|關了|关闭|關閉|结束|結束|取消)|(?:停止|停掉|结束|結束|关闭|關閉|关掉|關掉|取消|中止|不要再|别再|別再|不要|别|別)(?:(?:共享|分享)(?:我的|这个|這個)?(?:屏幕|螢幕|荧幕|画面|畫面|窗口|視窗)?|(?:我的|这个|這個)?(?:屏幕|螢幕|荧幕|画面|畫面|窗口|視窗)(?:的)?(?:共享|分享)))(?:了|吧|一下|好吗|好嗎|吗|嗎)*",
  },
];

/** Longer than any request with its courtesies. */
const MAX_CHARS = 160;

/** Japanese and Chinese are matched without their spaces. */
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const RULES = PHRASES.map(({ polite, request, pause, share }) => {
  const gap = CJK_RE.test(request) ? "" : " ";
  const whole = (words: string) => new RegExp(`^(?:(?:${polite})${gap})*(?:${words})(?:${gap}(?:${polite}))*$`, "u");
  return { request: whole(request), pause: whole(pause), share: whole(share), polite: new RegExp(`^(?:${polite})(?:${gap}(?:${polite}))*$`, "u") };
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

/** Word by word, what an assistant says of a call it has just paused ("Done, the call is on hold. Press Continue when you're ready."). */
const PAUSE_TALK = new Set((
  "ok okay alright all right sure of course got it it's its is i i'll i'm i've be here wait waiting have has put paused pause on hold the this your our my voice call call's conversation now just done "
  + "nothing nobody heard in until till when whenever as soon you you're are want ready to go press tap click say continue resume button microphone off "
  + "добре разбира се готово разговорът разговора обаждането е сега вече на пауза паузиран паузирано паузирах паузира сложих поставих ви ти го чакам изчаквам тук съм натисни натиснете бутона продължи продължаване когато щом си сте готов готова готови за да "
  + "in ordnung alles klar gut erledigt der das die den anruf gespräch ist jetzt nun pausiert auf ich habe es du sie drücke drücken tippe weiter fortsetzen wenn sobald bereit bist sind zum um zu warte hier bin "
  + "de acuerdo vale claro listo hecho la llamada conversación está en pausa pausada espera ahora he puesto pulsa pulse presiona continuar reanudar cuando quieras quiera estés esté lista para aquí estoy "
  + "d'accord c'est fait bien entendu l'appel est maintenant attente j'ai mis appuie appuyez sur continuer reprendre quand lorsque dès que tu vous es êtes seras serez prêt prête pour je suis là "
  + "va bene certo fatto chiamata conversazione è ora adesso attesa ho messo messa premi prema continua riprendi per riprendere quando sei pronto pronta vuoi sono qui "
  + "oké goed klaar het gesprek nu op gepauzeerd pauze staat wacht druk tik doorgaan verder hervatten als wanneer je u bent om te gaan ik ben hier "
  + "okej visst klart samtalet är pausat paus jag har pausat tryck på fortsätt för att fortsätta när redo väntar här vill"
).split(" "));
const PAUSE_TALK_CJK = /ok|continue|はい|わかりました|承知しました|かしこまりました|了解(?:です|しました)?|通話|電話|会話|現在|今|一時停止|一時中断|ポーズ|保留|中|しました|しています|して|した|です|ます|再開|続ける|続行|する|とき|時|準備が|でき|たら|ボタン|押して|ください|下さい|お待ち|ここで|まで|には|に|は|を|が|の|で|好的?|已经|已經|已|通话|通話|电话|電話|对话|對話|现在|現在|暂停|暫停|了|请|請|按下?|点击?|點擊?|继续|繼續|准备好|準備好|后|後|时|時|随时|隨時|即可|就|可以|我|在|这里|這裡|等|你|您|把/g;
/** That something IS paused, never the bare noun: "die Pause ist jetzt" is a break, and an answer. */
const PAUSED = "paused|on pause|на пауза|паузира(?:н|на|но|х)|pausiert|auf pause|en pausa|pausad[ao]|en pause|in pausa|gepauzeerd|op pauze|pausat|på paus";
const PAUSED_CJK = "(?:一時停止|一時中断|ポーズ)(?:中|し)(?:ました|ています|た)?(?:です)?|已(?:经|經)?(?:暂停|暫停)了?|(?:暂停|暫停)[了中]";
const PAUSED_RE = new RegExp(`(?<!\\p{L})(?:${PAUSED}|on hold|en (?:espera|attente)|in (?:attesa|de wacht))(?!\\p{L})|${PAUSED_CJK}|保留(?:中|にしました)`, "gu");
const PAUSED_ALONE_RE = new RegExp(`^(?:(?:it is |it's )?(?:${PAUSED})|${PAUSED_CJK})$`, "u");
const PRESS_RE = /(?<!\p{L})(?:press|tap|click|натисн|drück|tipp|puls|presion|appu|prem|druk|tik|tryck)|押|按|点击|點擊/u;
const CONTINUE_RE = /(?<!\p{L})(?:continu|resume|продълж|weiter|fortsetz|reanud|repren|riprend|doorgaan|verder|hervat|fortsätt)|continue|再開|続|继续|繼續/u;

/** Before or after such a sentence, and nothing by itself. "Done" and "yes" can be a result. */
const FILLER_RE = /^(?:ok|okay|alright|all right|sure|of course|got it|добре|разбира се|in ordnung|alles klar|gut|vale|claro|de acuerdo|d'accord|bien entendu|va bene|certo|oké|goed|okej|visst|はい|わかりました|承知しました|かしこまりました|了解(?:です|しました)?|好的?)$/u;
/** Said in front of it in the same sentence: "Done, the call is paused". */
const DONE_RE = /^(?:done|готово|erledigt|listo|hecho|c'est fait|fatto|klaar|klart)$/u;

/**
 * An assistant's answer without the sentences that only say that the call is
 * paused, and how it goes on: read out afterwards they are no news, and the
 * simple call reads out two sentences. Only a "paused" the answer begins with
 * is one, or one said of the call. In doubt a sentence stays: to hear of the
 * pause again is harmless, a lost result is not. "" when there was nothing else.
 */
export function withoutPauseWord(answer: string): string {
  const sentences = answer.match(/[^.!?…。！？\n]+[.!?…。！？\n]*\s*|[.!?…。！？\n]+\s*/gu) ?? [];
  const says = sentences.map((sentence) => {
    const plain = sentence.normalize("NFC").toLowerCase().replace(/[’‘ʼ]/g, "'").replace(/[\p{Extended_Pictographic}\uFE0F]/gu, "");
    const words = bare(plain);
    if (!words || FILLER_RE.test(words)) return "filler";
    const rest = words.replace(PAUSED_RE, " ");
    const only = CJK_RE.test(words) ? !words.replace(PAUSE_TALK_CJK, "") : words.split(" ").every((word) => PAUSE_TALK.has(word));
    if (!only || PAUSE_RE.test(rest)) return null;
    const goesOn = PRESS_RE.test(words) && CONTINUE_RE.test(words);
    if (rest === words) return goesOn ? "goes on" : null;
    const parts = plain.split(/[,;:、，；：—–]+/u).map(bare).filter((part) => part && !FILLER_RE.test(part) && !DONE_RE.test(part));
    if (parts.every((part) => PAUSED_ALONE_RE.test(part))) return "alone";
    if (!goesOn && !parts.every((part) => CALL_RE.test(part) && part.replace(PAUSED_RE, " ") !== part)) return null;
    return CALL_RE.test(words) ? "paused" : "alone";
  });
  const about = says.map((what, i) => (what === "alone" ? (says.slice(0, i).every(Boolean) ? "paused" : null) : what));
  return about.includes("paused") ? sentences.filter((_, i) => !about[i]).join("").trim() : answer.trim();
}

/** The words for a pause, in any of the languages: a "wait a minute" is mostly said to the voice, not about the call. */
const PAUSE_RE = /(?<!\p{L})(?:paus|pauz|пауз|on hold|hold the (?:line|call)|en (?:espera|attente)|in (?:attesa|de wacht)|vänteläge|unterbrech)|一時停止|一時中断|ポーズ|保留|暂停|暫停/u;

/** "Now you can stop looking at what I share": sharing, and an end of it, in one sentence of any of the languages. */
const SHARE_RE = /(?<!\p{L})(?:(?:screen ?)?(?:share[sd]?(?!\p{L})|sharing)|споделя|teilen|(?:bildschirm)?freigabe|compart(?!i?ment)|partag|condivi|(?:delen|deel|dela(?:r|t|de)?)(?!\p{L})|(?:skärm)?delning|schermdel)|共有|シェア|共享|分享/u;
const STOP_RE = /(?<!\p{L})(?:stop|end|quit|turn off|switch off|any ?more|no longer|спр(?:и|е|а)|прек|изключ|край|повече|beend|aufhör|hör|nicht mehr|dej|det[eé]n|termin|arrêt|cess|coup|plus|smett|interromp|ferm|basta|più|beëind|niet meer|slut|avslut|inte (?:längre|mer))|停止|終了|やめ|止め|结束|結束|关|關|停|不要|别|別/u;

const NOT_RE = /(?<!\p{L})(?:don't|do not|not|never|не|недей|недейте|nicht|kein|keine|no|nunca|ne|pas|non|niet|geen|inte)(?!\p{L})|不|別|别|ない/u;

/** A "not" its clause breaks off after: it is about what the rest of the sentence says ("do not, please, end the call"). A bare "no" is an answer. */
const OPEN_NOT_RE = /(?<!\p{L})(?:don't|not|never|недей|недейте|nicht|nunca|ne|pas|niet|inte)$/u;

/** Words that ask, however they are put, for the end of this call: not "close the window", and not "don't end the call". */
export const speaksOfEndingCall = (words: string): boolean => speaksOf(ENDING_RE, words);
/** The same for a pause of it: "let's pause the call there, there's someone at the door". Not "he said: pause". */
export const speaksOfPausingCall = (words: string): boolean => speaksOf(PAUSE_RE, words.replace(/[:：]/gu, " "), (clause) => RULES.some((rule) => rule.pause.test(clause)));

/** Words that ask, however they are put, for the end of the sharing. Only to be asked while a screen is shared. */
export const speaksOfStoppingShare = (words: string): boolean =>
  words.normalize("NFC").toLowerCase().replace(/[’‘ʼ]/g, "'").split(/[.!?…。！？\n]+/u).some((sentence) => SHARE_RE.test(sentence) && (STOP_RE.test(sentence) || NOT_RE.test(sentence)));

function speaksOf(wish: RegExp, words: string, saysItAll: (clause: string) => boolean = () => false): boolean {
  // One clause has to say it all: the "don't" of "I don't need anything else, you can disconnect us" belongs to another.
  return words.normalize("NFC").toLowerCase().replace(/[’‘ʼ]/g, "'").split(/[.!?…。！？\n]+/u).some((sentence) => {
    const clauses = sentence.split(/[,;:、，；：]+/u).map(bare);
    const open = clauses.findIndex((clause) => OPEN_NOT_RE.test(clause));
    return clauses.slice(0, open < 0 ? undefined : open)
      .some((clause) => wish.test(clause) && (CALL_RE.test(clause) || saysItAll(clause)) && !NOT_RE.test(clause));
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

/**
 * "I would rather that you do not see my display": a wish about the screen that does not name the
 * sharing. Left to the assistant it is a promise not to look, and the screen stays shared.
 */
const UNSEEN_RE = new RegExp(`^(?:${[
  // English
  "(?:(?:from now on|for now|now|please|okay|ok|actually) )*(?:i(?:'d| would) (?:rather|prefer)(?: it)?(?: that| if)? you (?:did not|didn't|do not|don't|not|no longer) (?:see|saw|look at|looked at|watch|watched|view|viewed)|i (?:(?:don't|do not) want you to|no longer want you to|want you to stop) (?:see|seeing|look at|looking at|watch|watching|view|viewing)|(?:don't|do not) (?:look at|watch|view)|stop (?:looking at|watching|viewing|seeing)|i (?:(?:don't|do not) want|no longer want) to (?:share|be sharing)) (?:my|the) (?:screen|display|monitor|desktop)(?: (?:any ?more|any longer|now|please|for now|from now on))*",
  // Bulgarian
  "(?:(?:от сега нататък|отсега нататък|вече|моля) )*(?:не искам (?:вече |повече )?да|предпочитам (?:вече |повече )?да не|спри да|спрете да|недей да) (?:ми )?(?:виждаш|виждате|гледаш|гледате) (?:вече |повече )?(?:екрана|дисплея|монитора)(?: ми)?(?: (?:вече|повече|моля))*|не искам (?:вече |повече )?да (?:си )?споделям (?:вече |повече )?екрана(?: (?:ми|си))?(?: (?:вече|повече))*|не ми (?:гледай|гледайте) (?:вече |повече )?екрана(?: (?:вече|повече|моля))*",
  // German
  "(?:(?:ab jetzt|bitte) )*(?:ich (?:möchte|will) nicht(?: mehr)? dass du (?:meinen|den) bildschirm (?:noch )?(?:siehst|ansiehst|anschaust|sehen kannst)|(?:mir wäre (?:es )?lieber|ich hätte lieber) (?:wenn|dass) du (?:meinen|den) bildschirm nicht(?: mehr)? (?:siehst|ansiehst|anschaust|sehen würdest)|(?:schau|sieh|guck) (?:dir )?(?:bitte )?(?:meinen|den) bildschirm (?:bitte )?nicht(?: mehr)? an|ich (?:möchte|will) (?:meinen|den) bildschirm nicht(?: mehr)? teilen|hör (?:bitte )?auf (?:meinen|den) bildschirm (?:anzusehen|anzuschauen))",
  // Spanish
  "(?:(?:a partir de ahora|por favor) )*(?:(?:ya )?no quiero que (?:veas|mires|sigas viendo|sigas mirando)|preferiría que (?:ya )?no (?:veas|vieras|mires|miraras)|(?:ya )?no mires|(?:ya )?no quiero compartir|deja de (?:ver|mirar)) (?:más )?(?:mi|la) pantalla(?: (?:más|por favor))*|prefiero que (?:ya )?no (?:veas|mires) (?:más )?(?:mi|la) pantalla(?: (?:más|por favor))*",
  // French
  "(?:(?:à partir de maintenant|désormais) )*(?:je (?:ne )?veux (?:pas|plus) que tu (?:voies|regardes)|je préf(?:ère|érerais) que tu ne (?:voies|regardes) (?:pas|plus)|(?:ne )?regarde (?:pas|plus)|je (?:ne )?veux (?:pas|plus) partager|arrête de regarder) (?:mon |l'|l )écran(?: s'il te plaît)?",
  // Italian
  "(?:(?:d'ora in poi|per favore) )*(?:non voglio (?:più )?che (?:tu )?(?:veda|guardi)|prefer(?:isco|irei) che (?:tu )?non (?:veda|vedessi|guardi|guardassi)|non guardare|non voglio (?:più )?condividere|smetti di guardare) (?:più )?(?:il mio schermo|lo schermo|il mio display)(?: (?:più|per favore))*",
  // Dutch
  "(?:(?:vanaf nu) )*(?:ik wil niet(?: meer)? dat je (?:mijn|het) scherm (?:nog )?(?:ziet|bekijkt|kunt zien)|ik heb liever (?:niet dat je (?:mijn|het) scherm (?:nog )?(?:ziet|bekijkt)|dat je (?:mijn|het) scherm niet(?: meer)? (?:ziet|bekijkt))|ik wil (?:mijn|het) scherm niet(?: meer)? delen|kijk (?:alsjeblieft )?niet(?: meer)? naar (?:mijn|het) scherm|stop met kijken naar (?:mijn|het) scherm|stop met naar (?:mijn|het) scherm te kijken)",
  // Swedish
  "(?:(?:från och med nu|från nu) )*(?:jag vill inte (?:längre )?att du (?:ser|tittar på)|jag (?:föredrar|skulle föredra) att du inte (?:ser|såg|tittar på)|titta inte (?:längre )?på|jag vill inte (?:längre )?dela|sluta titta på) (?:min skärm|skärmen)(?: (?:längre|mer|tack))*",
  // Japanese
  "(?:これからは|今後は)?(?:もう)?(?:私の)?画面[をは](?:もう)?見(?:ないで(?:ほしい|欲しい|ください|下さい|くれ)?|てほしくない|て欲しくない|られたくない|るのをやめて(?:ください|下さい)?)(?:です|ね)?|(?:もう)?(?:私の)?画面を(?:もう)?共有したくない(?:です)?",
  // Chinese
  "(?:从现在起|以后)?(?:请)?(?:我)?(?:不想让你|不想讓你|不希望你|不要|别|別)(?:再|继续|繼續)?(?:看到|看见|看見|看)(?:我的?)?(?:屏幕|螢幕|显示器)(?:了)?|我?(?:不想|不要)(?:再|继续|繼續)?(?:共享|分享)(?:我的?)?(?:屏幕|螢幕)(?:了)?",
].join("|")})$`, "u");

/** One finished utterance of the owner's: is it, as a whole, the request to end the call? */
export const asksToEndCall = (utterance: string): boolean => asksFor("request", utterance);
/** Or to pause it. */
export const asksToPauseCall = (utterance: string): boolean => asksFor("pause", utterance);
/** Or to share the screen no longer. */
export const asksToStopSharing = (utterance: string): boolean => asksFor("share", utterance);

function asksFor(what: "request" | "pause" | "share", utterance: string): boolean {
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
  const isRequest = (sentence: string) => RULES.some((rule) => rule[what].test(sentence)) || (what === "share" && UNSEEN_RE.test(sentence));
  return sentences.some(isRequest) && sentences.every((sentence) => isRequest(sentence) || RULES.some((rule) => rule.polite.test(sentence)));
}
