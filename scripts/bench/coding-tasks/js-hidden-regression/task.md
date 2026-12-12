The contacts import breaks on names with a comma in them: `Ada,"Lovelace, Countess",London` comes out as four fields instead of three. There's a failing test for it. Can you fix parseLine?
