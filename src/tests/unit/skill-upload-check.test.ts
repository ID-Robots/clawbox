/** The check a skill passes before it can go public (src/lib/skill-upload-check.ts, TASK-4110). Every key here is made up. */
import { describe, expect, it } from "vitest";
import { checkSkillFile, checkSkillText, skillFileText, type SkillFindingKind } from "@/lib/skill-upload-check";

const known = { names: ["Иван Иванов"], hosts: ["acme-box"], secrets: ["Tr0ubadour-literal"] };
const LETTERS = ["vKqTzWbNxRjLmHsY", "cPdFgQeUaIoXkBtM"].join("");
const SMALL_LETTERS = ["qzvkwtbnxrjlmhsy", "cpdfgqeuaioxkbtm"].join("");
const HEX = ["9f8a7b6c5d4e3f2a", "1b0c9d8e7f6a5b4c"].join("");
const kinds = (text: string) => new Set(checkSkillText(text, known).map((one) => one.kind));

describe("what stops an upload", () => {
  it.each([
    ["a key by its shape", ["sk", "proj", "abcdef0123456789ABCDEF"].join("-")],
    ["a key with an invisible sign in it", ["s\u200bk", "proj", "abcdef0123456789ABCDEF"].join("-")],
    ["this box's own token", ["claw", "abc123def456ghi"].join("_")],
    ["a private key", ["-----BEGIN OPENSSH", "PRIVATE KEY-----"].join(" ")],
    ["a sign-in header", "Authorization: Bearer abcDEF123456ghiJKL"],
    ["a password in an address", "postgres://bot:s3cretpw@db/orders"],
    ["a sign-in header without a digit", `Authorization: Bearer ${LETTERS}`],
    ["letters alone under a key's name, in quotes", `API_KEY = "${LETTERS}"`],
    ["letters alone under a key's name, bare", `client_secret: ${LETTERS.slice(0, 20)}`],
    ["small letters alone, in quotes", `API_KEY="${SMALL_LETTERS}"`],
    ["small letters alone, bare", `auth_token: ${SMALL_LETTERS.slice(0, 20)}`],
    ["capitals alone, in quotes", `API_KEY="${SMALL_LETTERS.toUpperCase()}"`],
    ["capitals alone, bare", `DB_PASSWORD=${SMALL_LETTERS.toUpperCase()}`],
    ["a password under its name", "DB_PASSWORD=S3cr3t!x"],
    ["a password in a sentence", "Паролата е Zima2026!"],
    ["a password in a table", "| password | Hunter2! |"],
    ["what this box holds as a secret", "Use Tr0ubadour-literal here."],
  ])("%s", (_, text) => {
    const found = checkSkillText(`First line.\n${text}\n`, known).filter((one) => one.kind === "secret");
    expect(found[0]).toEqual({ kind: "secret", line: 2, text: null });
  });
});

describe("a password that stands under no name", () => {
  it.each([
    "sshpass -p Robots2026 ssh a",
    "sshpass -pRobots2026 ssh a",
    "sshpass -p 'Robots 2026!' ssh a",
    "curl -u admin:Robots2026! https://x.io",
    "curl --user admin:Robots2026 https://x.io",
    "curl -u 'admin:Robots2026' https://x.io",
    "curl -u admin:'Robots2026!' https://x.io",
    'curl -u "admin":"Robots2026!" https://x.io',
    'run("curl -u admin:\\"Robots2026!\\" https://x.io", "x")',
    "smbclient //h/s -U admin%'Robots2026!'",
    "mysql -u root -p'Robots'2026! mydb",
    'echo "Robots2026!" | docker login -u me --password-stdin',
    "echo Robots2026! \\\n  | helm registry login -u me --password-stdin x.io",
    'docker login -u me --password-stdin <<< "Robots2026!"',
    'requests.get(url, auth=("admin", "Robots2026!"))',
    'HTTPBasicAuth("admin", "Robots2026!")',
    "server.login(user, 'Robots2026!')",
    '"/usr/bin/curl" https://x.io -d "$(a; b)" -u admin:Robots2026',
    'cd /srv && \\\n  "curl" https://x.io \\\n  -u admin:Robots2026',
    "$(command -v curl) https://x.io -d 'a;b' 2>&1 -u admin:Robots2026",
    'bash -c "curl https://x.io -d \'a;b\' -u admin:Robots2026"',
    "mysql -u root -pRobots2026 db",
    "mosquitto_pub -h mq -u bot -P Robots2026 -t a -m b",
    "mosquitto_sub -h mq -u bot --pw Robots2026! -t a",
    "ldapsearch -x -D cn=admin -w Robots2026 -b dc=x",
    "ldapsearch -xw 'Robots2026!' -b dc=x",
    "unzip -P Robots2026 a.zip",
    "zip -rP 'Robots2026!' a.zip dir",
    "7z x -pRobots2026 a.7z",
    "echo Robots2026 | passwd --stdin bot",
    "htpasswd -b .htpasswd admin Robots2026!",
    "htpasswd -nbB admin 'Robots2026!'",
    "mosquitto_passwd -b users bot Robots2026!",
    "lftp -u admin,Robots2026! sftp://x.io",
    "http -a admin:Robots2026! x.io",
    "https --auth admin:Robots2026! \\\n  x.io",
    "ab -A admin:Robots2026! x.io/",
    "xfreerdp /u:admin /p:Robots2026! /v:x",
    "rdesktop -u admin -p Robots2026! x",
    "openssl enc -aes256 -k Robots2026!",
    "openssl passwd -6 -salt ab Robots2026!",
    "keytool -list -storepass Robots2026!",
    "plink -ssh -pw Robots2026! a@b",
    "rar a -hpRobots2026! a.rar",
    "snmpget -v3 -u bot -a SHA -A Robots2026! x",
    "sqlplus -s scott/Robots2026!@db",
    "bcp db out f -U sa -P Robots2026!",
    "cqlsh -u a -p Robots2026!",
    "az login -u a -p Robots2026!",
    "helm registry login -u a -p Robots2026! x",
    "wpa_passphrase 'Home Net' Robots2026!",
    "nmcli c mod x wifi-sec.psk Robots2026!",
    "net rpc user -U admin%Robots2026!",
    "qpdf --encrypt '' Robots2026! 256 -- a b",
    "qpdf --encrypt x Robots2026! 256 -- a b",
    'qpdf --encrypt "$USER_PW" Robots2026! 256 -- a b',
    "qpdf --encrypt Robots2026! '' 256 -- a b",
    // An argument before it that is quoted in part, or put in by the shell.
    'wpa_passphrase Home" Net" Robots2026!',
    "wpa_passphrase Home\\ Net Robots2026!",
    "wpa_passphrase $(cat $(ls ssid)) Robots2026!",
    "wpa_passphrase `cat ssid` Robots2026!",
    'htpasswd -b my" file" admin Robots2026!',
    "htpasswd -nb ad'min x' Robots2026!",
    "mosquitto_passwd -b my\\ file bot Robots2026!",
    "rabbitmqctl add_user ${BOT:-a bot} Robots2026!",
    'mc alias set x $URL my" admin" Robots2026!',
    'ssh-keygen -t ed25519 -N "Robots2026!" -f id',
    "ssh-keygen -p -P Robots2026! -N '' -f id",
    'client.username_pw_set("bot", "Robots2026!")',
    // MySQL and MariaDB, as a statement and in the client's `-e`.
    "CREATE USER 'bot'@'%' IDENTIFIED BY 'Robots2026!';",
    "  IDENTIFIED BY 'Robots2026!'",
    "ALTER USER 'bot'@'%' IDENTIFIED WITH mysql_native_password BY 'Robots2026!';",
    "ALTER USER bot IDENTIFIED VIA mysql_native_password USING PASSWORD('Robots2026!');",
    "grant all on db.* to 'bot'@'%' identified by 'Robots2026!';",
    "  to 'bot'@'%' identified by 'Robots2026!'",
    "  identified by 'Robots2026!'",
    "create user a identified by '$PASS', b identified by 'Robots2026!';",
    `mysql -u root -e "CREATE USER 'bot'@'%' IDENTIFIED BY 'Robots2026!'"`,
    'mysql -u root -e "CREATE USER bot IDENTIFIED BY \\"Robots2026!\\""',
    "SET PASSWORD FOR 'bot'@'%' = 'Robots2026!';",
    "SET PASSWORD FOR 'bot'@'%' = PASSWORD('Robots2026!');",
    "pdftk a.pdf input_pw Robots2026! output b.pdf",
    "pdftotext -upw Robots2026! a.pdf",
    "rabbitmqctl add_user bot Robots2026!",
    "mc alias set x $URL admin Robots2026!",
    "sudo -S apt update <<< 'Robots2026!'",
    "echo Robots2026! | su -c id bob",
    "echo Robots2026! | sudo cryptsetup open x y",
    "echo Robots2026! | gpg --batch --passphrase-fd 0 -d a",
    "printf 'Robots2026!\\nRobots2026!\\n' | sudo smbpasswd -s -a bob",
    'pw = "Robots2026!"',
    "PW: Robots2026!",
    "wifi_pw=Robots2026!",
    "WIFI_PW_PROD=Robots2026!",
    "user: admin pw: Robots2026!",
    "docker login -u me -p Robots2026",
    "redis-cli -a Robots2026",
    "smbclient //h/s -U admin%Robots2026",
    "tool --password Robots2026!",
    "echo Robots2026 | sudo -S ls",
    "echo 'root:Robots2026' | chpasswd",
    "curl https://x.io \\\n  -X POST \\\n  -u admin:Robots2026",
    "cd /srv && \\\ncurl https://x.io \\\n  -X POST \\\n  -u admin:Robots2026",
    "cd /srv && \\\n  mysql -h db -u root \\\n  -pRobots2026 shop",
    "curl https://x.io \\\n  -H 'User-Agent: client' \\\n  -u admin:Robots2026",
    "curl https://x.io \\\n  -H 'User-Agent: redis-cli' \\\n  -u admin:Robots2026",
    "curl https://x.io \\\n  -A mysql \\\n  -u admin:Robots2026",
    'curl https://x.io \\\n  -d "{\\"db\\": \\"mysql\\"}" \\\n  -u admin:Robots2026',
    "cd /srv && \\\necho Robots2026 | \\\n  sudo -S ls",
    "curl https://x.io \\\n  -H 'Accept: a;b' \\\n  -d 'x && y' \\\n  -u admin:Robots2026",
    "curl https://x.io \\\n  -d a\\;b \\\n  -X POST 2>&1 \\\n  -u admin:Robots2026",
    "curl https://x.io -d '{ \\\n  a; b }' \\\n  -u admin:Robots2026",
    "curl https://x.io \\\n  -d $(cat a; cat b) \\\n  -T `ls | head -1` \\\n  -u admin:Robots2026",
    'curl https://x.io \\\n  -d "$(printf "%s;" body)" \\\n  -u admin:Robots2026',
    'curl https://x.io \\\n  -d "`printf "%s;" body`; x" \\\n  -u admin:Robots2026',
    'curl https://x.io \\\n  -d "$(echo "${NOTE:-a;b}" \\\n  | jq .; date)" \\\n  -u admin:Robots2026',
    "curl https://x.io \\\n  -d ${BODY:-a;b} \\\n  -u admin:Robots2026",
    'curl https://x.io \\\n  -d "${BODY:-it\'s a;b}" \\\n  -u admin:Robots2026',
    "curl https://x.io \\\n  -d $'it\\'s; a' \\\n  -u admin:Robots2026",
    "curl \\\n  https://x.io/?a=1&b=2 \\\n  -u admin:Robots2026",
    "curl https://x.io 2>&1 -u admin:Robots2026",
    "curl https://x.io 2>&1 \\\n  -u admin:Robots2026",
    'curl https://x.io -d "$(printf "%s;" body)" -u admin:Robots2026',
    "mysql -e 'select 1; select 2' -pRobots2026",
    "curl https://x.io -d `cat a; cat b` -u admin:Robots2026",
    "echo ok; \\\n  curl https://x.io \\\n  -X POST \\\n  -u admin:Robots2026",
    "tool login --password \\\n  Robots2026!",
    "tool login --password \\\n  'Robots2026!' \\\n  --host db",
    "export DB_PASSWORD=\\\nRobots2026!",
  ])("on a command line stops the upload: %j", (text) => {
    expect(kinds(text)).toEqual(new Set(["secret"]));
  });

  it.each([
    "Login: admin / Robots2026!",
    "Вход: admin / Robots2026!",
    "user admin password Robots2026",
    "с парола Robots2026",
    "Message PIN is 4512",
    "ПИН: 4512",
    "Cookie: session=a8f3k2m9x7q1w5e8r4t6",
    "| User | Password |\n|---|---|\n| admin | Robots2026! or Robots2027! |",
    SMALL_LETTERS,
    'API_KEY="internationalization"',
  ])("in a sentence needs a yes: %j", (text) => {
    expect(kinds(text)).toEqual(new Set(["maybe"]));
  });

  it.each([
    "sshpass -e ssh root@host",
    'echo "curl; status" -u report:Run2026x',
    'echo "curl; status" \\\n  -u report:Run2026x',
    'echo "$(curl https://x.io; date)" -u report:Run2026x',
    'echo status \\\n  "$(curl https://x.io; date)" \\\n  -u report:Run2026x',
    "curl -u admin:'$PASS' https://x.io",
    'run("curl -u $USER:$PASS", "x2")',
    'run("curl -u \\"$USER:$PASS\\"", "x2")',
    '["-u", "admin:password"], 2',
    'echo "$TOKEN" | docker login -u me --password-stdin',
    'requests.get(url, auth=("user", "password"))',
    "server.login(user, os.environ['X2'])",
    'server.login("user", PASS_2026)',
    'curl -u "$USER:$PASS" https://x.io',
    "mysql -p mydb",
    "mosquitto_pub -h mq -p 1883 -P $MQ_PASS -t a2026 -m b",
    "ldapsearch -x -W -b dc=x2026",
    "unzip -p a2026.zip x.txt",
    "mkdir -P build2026",
    'echo "$NEW" | passwd --stdin bot',
    "htpasswd -c .htpasswd admin2026",
    "htpasswd -nb admin $PASS2",
    'qpdf --encrypt "" "" 256 -- a2026 b',
    "qpdf --encrypt $USER_PW $OWNER_PW 256 -- a2026 b",
    'ssh-keygen -t ed25519 -N "" -f id2026',
    'ssh-keygen -t ed25519 -N "$PASS2" -f id2026',
    "client.username_pw_set(USER, PASS_2026)",
    "CREATE USER 'bot2026'@'%' IDENTIFIED BY '$PASS2';",
    "CREATE USER 'bot2026'@'%' IDENTIFIED BY '<password>';",
    "ALTER USER bot2026 IDENTIFIED WITH auth_socket;",
    "SET PASSWORD FOR 'bot2026'@'%' = '${PASS2}';",
    "Each file is identified by 'sha256' and its size.",
    "You can create a list; each row is identified by 'id2026'.",
    "lftp -u bob2026 sftp://x.io",
    "http -a $USER:$PASS2 x.io",
    "curl https://x.io -a report:Run2026x",
    "xfreerdp /u:bob2026 /port:3390",
    "openssl passwd -6 -salt ab2026 -stdin",
    "openssl enc -aes256 -kfile key2026.txt",
    "plink -P 2222 bob@b2026",
    "unrar x a2026.rar",
    "sqlplus /nolog @run2026.sql",
    "sqlplus scott@db2026",
    "pdftotext -layout a2026.pdf",
    "echo build2026 | su - bob",
    "pw = sync_playwright().start()",
    "with sync_playwright() as pw: browser = pw.chromium.launch()",
    "def run(pw: Playwright) -> None:",
    "wpw: Robots2026x",
    "g.capW = cap.offsetWidth;",
    "capW = 2026px",
    'PW="$WIFI_PW"',
    "mkdir -p build/out2026",
    "docker run -p 8080:80 nginx1",
    "cp -a src2 dst2",
    "nmap -p 8000 x",
    "ps -p 12345a",
    "If the password doesn’t match, enter it again, then press OK.",
    "docker login -u me --password-stdin && docker run -p 8080:80 nginx1",
  ])("is not seen where there is none: %j", (text) => {
    expect(kinds(text)).toEqual(new Set());
  });

  // SQL needs no "\" where a statement goes on, and it can be cut at any word.
  it.each([
    ["CREATE USER 'bot'@'%' IDENTIFIED BY\n  'Robots2026!';", 2],
    ["CREATE USER 'bot'@'%' IDENTIFIED\r\n  BY 'Robots2026!';", 2],
    ["CREATE USER 'bot'@'%' IDENTIFIED BY\n\n  'Robots2026!';", 3],
    ["ALTER USER 'bot'@'%'\n  IDENTIFIED WITH mysql_native_password\n  BY\n  'Robots2026!';", 4],
    ["create user bot\n  identified by\n  'Robots2026!';", 3],
    ["alter user bot\n  require ssl identified by 'Robots2026!';", 2],
    ["grant all on db.*\n  to bot identified by 'Robots2026!';", 2],
    ["SET PASSWORD FOR 'bot'@'%' =\n  'Robots2026!';", 2],
    ["SET PASSWORD FOR 'bot'@'%'\n  = PASSWORD('Robots2026!');", 2],
    ["SET PASSWORD FOR\n  'bot'@'%' = 'Robots2026!';", 2],
    ["SET PASSWORD FOR bot@localhost = PASSWORD(\n  'Robots2026!'\n);", 2],
  ])("in a statement over several lines: %j", (text, line) => {
    expect(checkSkillText(text, known).filter((one) => one.kind === "secret")).toEqual([{ kind: "secret", line, text: null }]);
  });

  it.each([
    "CREATE USER 'bot'@'%' IDENTIFIED BY\n  '$PASS2';",
    "SET PASSWORD FOR 'bot'@'%' =\n  '<password>';",
    "CREATE USER bot IDENTIFIED BY\n  RANDOM PASSWORD;\nSELECT 'Robots2026x';",
    "We grant access to all.\nEach file is identified by 'Robots2026!' here.",
    "# Set password for\nHOST_2026 = \"office-2026x\"",
  ])("nothing in what goes on with something else: %j", (text) => {
    expect(checkSkillText(text, known).filter((one) => one.kind === "secret" || one.kind === "maybe")).toEqual([]);
  });

  it("after a Windows share", () => {
    expect(kinds("net use z: \\\\srv\\x Robots2026! /user:admin")).toEqual(new Set(["secret", "path"]));
    expect(kinds("net use z: \\\\srv\\x2026 /user:bob2026")).toEqual(new Set(["path"]));
  });

  it.each([
    "token = myTokenProviderFromSettings",
    "api_key = readMyApiKeyFromTheEnvironment",
    "API_KEY=CLAWBOX_RUN_CPU_BUDGET",
    "secret: correcthorsebatterystaple",
    "Passwort: datenschutzgrundverordnung",
    "token: aaaaaaaaaaaaaaaaaaaaaaaa",
  ])("joined words do not stop the upload: %j", (text) => {
    expect(kinds(text)).not.toContain("secret");
  });
});

describe("a value under a secret's name", () => {
  const SIXTEEN = SMALL_LETTERS.slice(0, 16);

  it.each([
    `API_KEY_PROD=${HEX}`,
    `STRIPE_SECRET_KEY_LIVE=${HEX}`,
    "DB_PASSWORD_PROD=Robots2026!",
    `{"user": "bob", "apiKeyLive": "${SIXTEEN}"}`,
    `API key (production): ${SIXTEEN}`,
    "Password for the NAS: Robots2026!",
    "<password>Robots2026!</password>",
    `<api_key>${HEX.slice(0, 12)}</api_key>`,
    `| API key | prod | ${HEX.slice(0, 12)} |`,
    `service,API_KEY\nstore,${HEX}\n`,
    "user;password;note\nbob;Robots2026!;x\n",
    `API_KEY="${SIXTEEN}"`,
    `API_KEY="${SMALL_LETTERS.slice(0, 16)}-${SMALL_LETTERS.slice(16)}"`,
    `API_KEY=${SMALL_LETTERS.slice(0, 12)}`,
    "client_secret: 482910384756",
  ])("that is no word stops the upload, wherever the words stand in the name: %j", (text) => {
    expect(kinds(text)).toEqual(new Set(["secret"]));
  });

  it.each(["API_KEY=production", "API_KEY_PROD=1234567", 'client_secret: "correct-horse"', "DB_PASSWORD_PROD=sunshine", "API_KEY=production.main", 'API_KEY="super-secret"', "service,API_KEY\nstore,production\n", "| password | sunshine |"])("that could be one is never passed over: %j", (text) => {
    expect(kinds(text)).toEqual(new Set(["maybe"]));
  });

  it.each([
    "API_KEY_PROD=$STRIPE_KEY",
    'apiKeyLive: process.env["API_KEY"],',
    "client = connect(api_key=cloud_api_key)",
    "DB_PASSWORD_PROD=<your password>",
    "API key (production): ask the owner for it",
    "api_key: https://x.io/account/keys",
    "service,API_KEY\nstore,required\n",
    "def connect(self, api_key: str):",
  ])("that is a reference, a placeholder or a sentence is none: %j", (text) => {
    expect(kinds(text)).toEqual(new Set());
  });

  it.each(["API_KEY_FILE=keys2.json", "password_min_length: 12345", "secretName: orders2026", "Password policy: 12characters"])("does not count when the name ends in something else: %j", (text) => {
    expect(kinds(text)).toEqual(new Set());
  });
});

describe("a table with a column of keys or passwords", () => {
  const table = (head: string, cell: string) => `| Name | ${head} | Note |\n|:-----|---------|------|\n| Acme | ${cell} | live |\n\nThen run cat orders2026 | sort9backwards and read on.\n`;

  it.each([
    ["API_KEY", HEX],
    ["**API key**", `\`${SMALL_LETTERS}\``],
    ["Client secret", HEX],
    ["Password", "Robots2026!"],
    ["Парола", "Robots2026!"],
  ])("under %s a value of one word stops the upload, in its own line only", (head, cell) => {
    expect(checkSkillText(table(head, cell), known)).toEqual([{ kind: "secret", line: 3, text: null }]);
  });

  it("several words need a yes at most", () => {
    expect(checkSkillText(table("API_KEY", `${HEX} until May`), known)).toEqual([{ kind: "maybe", line: 3, text: null }]);
  });

  it.each([["API_KEY", "required"], ["Password", "at least 8 characters"], ["Password", "$DB_PASSWORD"], ["Token", "UINT16_BE"]])("under %s %j is not one", (head, cell) => {
    expect(kinds(table(head, cell))).toEqual(new Set());
  });
});

it.each<[string, SkillFindingKind, string]>([
  ["ivan@acme.example", "email", "ivan@acme.example"],
  ["Clone git@git.acme.example:orders.", "email", "git@git.acme.example"],
  ["Попитай Мария Петрова за това.", "name", "Мария Петрова"],
  ["Call +359 88 123 4567.", "phone", "+359 88 123 4567"],
  ["The printer is at 192.0.2.7.", "address", "192.0.2.7"],
  ["The server is at 2a01:4f8:c17:1234::5.", "address", "2a01:4f8:c17:1234::5"],
  ["Open <http://intranet> first.", "address", "http://intranet"],
  ["Ask ivan@acme.example or see <http://intranet>.", "address", "http://intranet"],
  ["The start page is http://intranet.", "address", "http://intranet"],
  ["Copy it from /home/maria/reports.", "path", "/home/maria"], // public-hygiene: allow a made-up person
])("points out %j", (text, kind, said) => {
  const found = checkSkillText(text, known);
  expect(found.some((one) => one.kind === kind && one.text?.includes(said))).toBe(true);
  expect(found.some((one) => one.kind === "secret")).toBe(false);
});

it.each(['password = os.environ["DB_PASSWORD"]', "api_key: <your key>", "password: ${DB_PASSWORD}", "The password is stored in the vault.", "max_tokens: 4096", "Set `API_KEY` in the settings.", "Write 2001:db8::1, at 10:30:45, in std::vector.", "Clone git@github.com:acme/orders.git and open logo@2x.png."])("leaves %j alone", (text) => {
  expect(kinds(text)).toEqual(new Set());
});

it.each(["clients/Ivan Petrov/contract.md", "clients/Ivan_Petrov.md", "Ivan-Petrov/notes.md"])("points out the person in the path %j", (path) => {
  expect(checkSkillFile({ path, bytes: Buffer.from("x"), text: "x" }, known)).toEqual([{ kind: "name", line: null, text: "Ivan Petrov" }]);
});

it("asks for a look at a file that is no text", () => {
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);
  expect(skillFileText(bytes)).toBeNull();
  expect(checkSkillFile({ path: "logo.png", bytes, text: null }, known)).toContainEqual({ kind: "unreadable", line: null, text: null });
});

describe("a long value on a line, or in a table, that speaks of a key", () => {
  const value = ["8f3kd02mZp", "Q91xLw77ab"].join("");
  it.each([
    ["a Token column", `| Service | Token |\n|---|---|\n| Store | ${value} |`],
    ["a Token column with a hex value", `| Service | Token |\n|---|---|\n| Store | ${"9a0b1c2d".repeat(4)} |`],
    ["a Key column, second row", `| Service | Key |\n|---|---|\n| Mail | none |\n| Store | ${value} |`],
    ["a token column of a CSV file", `service,token\nstore,${value}\n`],
    ["no sign between", `Use the API key ${value} here`],
    ["an arrow", `API key -> ${value}`],
    ["an argument", `set("API_KEY", "${value}")`],
  ])("needs a yes: %s", (_, text) => {
    expect(kinds(text)).toEqual(new Set(["maybe"]));
  });
  it.each([
    ["names and words", "| Token | Meaning |\n|---|---|\n| color-primary-500 | the main colour |\n| claude-opus-5-6-fast | a model |"],
    ["a build number after the table", `| Token | Meaning |\n|---|---|\n| short | x |\n\nBuild ${value} is out`],
  ])("says nothing about %s", (_, text) => {
    expect(kinds(text)).toEqual(new Set());
  });
});

it("reads a CSV row whose first cell is empty", () => {
  for (const sep of [",", ";", "\t"]) {
    const text = `service${sep}password\n${sep}Robots2026!\nnas${sep}Robots2027!\n`;
    expect(checkSkillText(text, known).filter((one) => one.kind === "secret").map((one) => one.line)).toEqual([2, 3]);
  }
});

it("finds a password and a token in text of an older encoding", () => {
  const token = `hf_${["aB3dE5gH7jK9", "mN1pQ3sT5v"].join("")}`;
  const cyrillic = Buffer.from([0xcf, 0xe0, 0xf0, 0xee, 0xeb, 0xe0]); // "Парола" in windows-1251
  const found = (bytes: Uint8Array) => checkSkillFile({ path: "notes.txt", bytes, text: skillFileText(bytes) }, known).map((one) => one.kind);
  expect(found(Buffer.from("Gr\u00fc\u00dfe\nPassword: Zima2026!\n", "latin1"))).toEqual(["unreadable", "secret"]);
  expect(found(Buffer.from(`Gr\u00fc\u00dfe ${token}\n`, "latin1"))).toEqual(["unreadable", "secret"]);
  expect(found(Buffer.from(`\0\u0001 ${token} \0`, "latin1"))).toEqual(["unreadable", "secret"]);
  expect(found(Buffer.concat([cyrillic, Buffer.from(": Zima2026!\n")]))).toEqual(["unreadable", "secret"]);
  expect(found(Buffer.from("Gr\u00fc\u00dfe aus K\u00f6ln\n", "latin1"))).toEqual(["unreadable"]);
});

it("asks about a password that is written like a variable or a call, and not about a real one", () => {
  for (const text of ['password: "$ecret2026"', 'DB_PASSWORD="Summer(2026)x"', 'DB_PASSWORD="Summer(2026)"', "DB_PASSWORD=Summer(2026)x", "The password is $ecret2026", "sshpass -p '$ecret2026' ssh a@host", "mysql -u root -p'$ecret2026' db", "Login: admin / $ecret2026"]) expect([text, [...kinds(text)]]).toEqual([text, ["maybe"]]);
  for (const text of ['password: "$DB_PASSWORD"', 'DB_PASSWORD="$DB_PASSWORD_2"', "password = args[1]", 'password = getpass("Password: ")', "API_KEY=$(cat key.txt)"]) expect([text, [...kinds(text)]]).toEqual([text, []]);
});

it("asks when such a password has punctuation in it, and when one made of a word stands in a sentence", () => {
  for (const value of ["$ecret-2026", "$ecret.2026", "$ecret@2026", "Summer(2026)!", "Summer(2026)-x", "Zima(2026!)"]) {
    for (const text of [`password: "${value}"`, `DB_PASSWORD=${value}`, `The password is ${value}`, `sshpass -p '${value}' ssh a@host`]) expect([text, [...kinds(text)]]).toEqual([text, ["maybe"]]);
  }
  for (const text of ["The password is Welcome!2026", "The password is Summer-2026!"]) expect([text, [...kinds(text)]]).toEqual([text, ["maybe"]]);
  for (const text of ['password: "$DB_PASS2-old"', "password = load(p1)[0]", 'password = cfg.get("x1").strip()', 'PASSWORD="$PASS1:$PASS2"', "The password is 12-character"]) expect([text, [...kinds(text)]]).toEqual([text, []]);
});

it("takes a flag for curl's own only up to the end of its command", () => {
  expect(kinds("curl https://example.com; echo -u report:Run2026")).toEqual(new Set());
  expect(kinds("curl https://example.com && echo -u report:Run2026")).toEqual(new Set());
  expect(kinds('curl "https://example.com/?a=1&b=2" -u report:Run2026x')).toEqual(new Set(["secret"]));
  expect(kinds("curl -H 'Accept: a;b' -u report:Run2026x https://example.com")).toEqual(new Set(["secret"]));
  expect(kinds("curl https://example.com/?a=1\\&b=2 -u report:Run2026x")).toEqual(new Set(["secret"]));
  expect(kinds("curl https://example.com/?a=1\\&b=2; echo -u report:Run2026x")).toEqual(new Set());
  for (const sign of ["&&", ";", "|", "||", "&"]) {
    expect(kinds(`curl https://example.com \\\n  ${sign} echo status \\\n  -u report:Run2026x`)).toEqual(new Set());
    expect(kinds(`curl https://example.com ${sign} \\\n  echo status \\\n  -n \\\n  -u report:Run2026x`)).toEqual(new Set());
    expect(kinds(`curl https://example.com \\\n  ${sign}echo status \\\n  -u report:Run2026x`)).toEqual(new Set());
    expect(kinds(`curl https://example.com \\\n  -d "$(printf "%s;" a)" -H "\${A:-b;c}" ${sign} echo status \\\n  -u report:Run2026x`)).toEqual(new Set());
  }
});

it("takes no flag and no variable for a password on the next line", () => {
  for (const text of ["tool login --password \\\n  --host db", "tool login --password \\\n  $DB_PASSWORD", "export DB_PASSWORD=\\\n  \\\n", "tool --password-stdin \\\n  registry.io"]) expect([text, [...kinds(text)]]).toEqual([text, []]);
});

it("finds a secret of this box with a letter that has another plain form", () => {
  const secret = "Casa1\u00bapuerta";
  expect(checkSkillText(`Use ${secret} at the door`, { ...known, secrets: [secret] }).map((one) => one.kind)).toEqual(["secret"]);
});

it("reads Japanese and Chinese, which put no space between words", () => {
  for (const text of ["パスワードはZima2026!", "密码是Zima2026!"]) expect([text, [...kinds(text)]]).toEqual([text, ["secret"]]);
  expect(kinds("密码是否正确")).toEqual(new Set());
  const people = { ...known, names: ["田中太郎", "李明"] };
  for (const text of ["田中太郎に確認する", "请联系李明。"]) expect(checkSkillText(text, people).map((one) => one.kind)).toEqual(["name"]);
});

it("asks about a short sign-in header without a digit, and not about words after its name", () => {
  const kinds = (text: string) => checkSkillText(text, known).map((one) => one.kind);
  for (const text of [`Authorization: Basic ${Buffer.from("user:pass").toString("base64")}`, `Authorization: Bearer ${["qWxZkLp", "TvBnMh"].join("")}`]) expect(kinds(text)).toEqual(["maybe"]);
  for (const text of ["Use Basic authentication here.", "Token verification fails.", "Authorization: Bearer YOUR_TOKEN_HERE", "Authorization: Bearer $ACCESS_TOKEN"]) expect(kinds(text)).toEqual([]);
});

it("finds names that are ordinary words too, or have a capital or an apostrophe inside", () => {
  const names = (text: string) => checkSkillText(text, known).filter((one) => one.kind === "name").map((one) => one.text);
  expect(names("Send the invoice to Mark Johnson.")).toEqual(["Mark Johnson"]);
  expect(names("Ask April Jones, John McDonald and Patrick O'Brien.")).toEqual(["April Jones", "John McDonald", "Patrick O'Brien"]);
  expect(names("Open it on a MacBook Pro. Mark Tasks as done. April Report.")).toEqual([]);
});

it("asks about an app password written in groups of letters", () => {
  for (const text of ["App password: abcd efgh ijkl mnop", "| Password | abcd efgh ijkl mnop |", "| Mail | Password |\n|---|---|\n| office | xkqz jwvp hbtr mdfs |"]) expect([text, [...kinds(text)]]).toEqual([text, ["maybe"]]);
  for (const text of ["Password: must have more than 8 letters", "The password must have more than that"]) expect([text, [...kinds(text)]]).toEqual([text, []]);
});

it("asks about a password in an address that looks like a variable", () => {
  expect(kinds("amqp://bot:$ecret2026@localhost:5672")).toEqual(new Set(["maybe"]));
  expect(kinds("amqp://bot:$DB_PASS2@localhost:5672")).toEqual(new Set());
});

it("asks about a generated value right after an equals sign, whatever its name", () => {
  for (const text of [`WEBHOOK_SIG=${HEX}`, `SESSION=${HEX}`, `https://example.com/x?sig=${HEX}`]) expect([text, [...kinds(text)]]).toEqual([text, ["maybe"]]);
  expect(kinds("REPORT=weekly_report_for_the_whole_team_2")).toEqual(new Set());
});

it("connects a secret's name with its value in the field beside it", () => {
  const at = (text: string) => checkSkillText(text, known).map((one) => [one.kind, one.line]);
  expect(at('env:\n  - name: DB_PASSWORD\n    value: "Robots2026!"')).toEqual([["secret", 3]]);
  expect(at('{"name": "DB_PASSWORD", "value": "Robots2026!"}')).toEqual([["secret", 1]]);
  expect(at('{\n  "key": "DB_PASSWORD",\n  "type": "text",\n  "value": "Robots2026!"\n}')).toEqual([["secret", 4]]);
  expect(at('- name: DB_PASSWORD\n  value: "$(DB_PASSWORD)"\n- name: GREETING\n  value: "Robots2026!"')).toEqual([]);
  expect(at('- name: DB_PASSWORD\n- name: GREETING\n  value: "Robots2026!"')).toEqual([]);
  expect(at('- name: DB_PASSWORD\n- value: "Robots2026!"')).toEqual([]);
  expect(at('  - name: DB_PASSWORD\n  - value: "Robots2026!"')).toEqual([]);
  expect(at('{"name": "  DB_PASSWORD  ", "value": "Robots2026!"}')).toEqual([["secret", 1]]);
});

it("connects them the other way round too, inside one entry only", () => {
  const at = (text: string) => checkSkillText(text, known).map((one) => [one.kind, one.line]);
  expect(at('{"value": "Robots2026!", "name": "DB_PASSWORD"}')).toEqual([["secret", 1]]);
  expect(at('env:\n  - value: "Robots2026!"\n    name: DB_PASSWORD')).toEqual([["secret", 2]]);
  expect(at('{\n  "value": "Robots2026!",\n  "type": "text",\n  "key": "DB_PASSWORD"\n}')).toEqual([["secret", 2]]);
  expect(at("- value: 'Robots2026!'\n  name: GREETING\n- value: Robots2027!\n  name: DB_PASSWORD")).toEqual([["secret", 3]]);
  for (const text of [
    '- name: GREETING\n  value: "Robots2026!"\n- name: DB_PASSWORD',
    'name: GREETING\nvalue: "Robots2026!"\nname: DB_PASSWORD',
    '[a]\nvalue = "Robots2026!"\n[b]\nname = "DB_PASSWORD"',
    'value: "Robots2026!"\n\nname: DB_PASSWORD',
    '[{"value": "Robots2026!"}, {"name": "DB_PASSWORD"}]',
    '- value: "$(DB_PASSWORD)"\n  name: DB_PASSWORD',
  ]) expect([text, at(text)]).toEqual([text, []]);
});

it("takes a quoted value for a placeholder only when it is nothing else", () => {
  for (const text of ['DB_PASSWORD="My-Dog-Rex!"', 'password: "Enter-Sandman!"', 'password: "My-Dog-Rex"']) expect([text, [...kinds(text)]]).toEqual([text, ["maybe"]]);
  for (const text of ['API_KEY="your-openai-api-key"', 'password: "changeme"', 'password: "enter password here"', 'API_KEY="paste-token-here"', 'password: "my_password"', 'press(key="Enter")']) expect([text, [...kinds(text)]]).toEqual([text, []]);
});

it("reads a long table cell that looks like a call, and a long run of spaces, in no time", () => {
  const start = performance.now();
  checkSkillText(`| password | a(${"1".repeat(60_000)} |`, known);
  checkSkillText(`password name${" ".repeat(60_000)}x`, known);
  checkSkillText(`password${" ".repeat(60_000)}x`, known);
  checkSkillText(`password name: ${" ".repeat(60_000)}x`, known);
  checkSkillText(`password:${" ".repeat(60_000)}x`, known);
  checkSkillText(`password is ${" ".repeat(7_900)}`.repeat(8), known);
  for (const mark of [".", ";", ">"]) checkSkillText(`| password | ${mark.repeat(60_000)}x`, known);
  checkSkillText("I-".repeat(30_000), known);
  for (const name of ["color", "DB_PASSWORD"]) checkSkillText(`[${`{"value":"Robots2026","name":"${name}"},`.repeat(10_000)}{"key":"x"}]`, known);
  checkSkillText("curl x \\\n  --password \\\n  && a \\\n".repeat(1_000), known);
  for (const mark of ["(", "(`", '"$(', "${", "'a' "]) checkSkillText(`curl x \\\n${mark.repeat(30_000)} \\\n  -u a:b`, known);
  checkSkillText(`curl x \\\n${"${".repeat(30_000)}${"``".repeat(30_000)} \\\n  -u a:b`, known);
  checkSkillText(`curl "a;b" ${"-u a:'b'\"c\"".repeat(7_000)}`, known);
  checkSkillText(`${"x ".repeat(100_000)}${"value=a name=password ".repeat(10_000)}`, known);
  expect(performance.now() - start).toBeLessThan(2_000);
});
