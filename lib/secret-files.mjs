// The server's deny list for secret files (analyzers/ts/src/fs-tools.ts SECRET_FILES and isSecretFile in Flowmaps, used by
// the kernel's denied()), ported word for word, so no path the server would refuse is ever sent. Keep it in step.
const SECRET_FILES = new RegExp(
  String.raw`(^|\/)\.?(\.env([._-][^/]*)?|[^/]+\.env(?![^/]*\.(?:[cm]?[jt]sx?|c[jt]s|pyi?|go|rb|rs|java|kts?|cs|php|swift|scala|c|h|cc|cpp|hpp|sh)$)(\.[a-z0-9_-]+){0,2}|env\.(?:json|ya?ml|list)|\.envs\/[^/]+\/[^/]+|\.envrc|\.dev\.vars(\.[^/]*)?|\.runtimeconfig\.json|[^/]*credentials[^/]*\.json|credentials\.(?:ya?ml|toml|ini|xml|conf|cfg|properties|txt|csv|db)|[^/]*service[-_]?account[^/]*\.json|[^/]*firebase[-_]adminsdk[^/]*\.json|[^/]*client[-_]?secret[^/]*\.json|[^/]*keyfile[^/]*\.json|([^/]*[-_.])?(?:private|api|access|secret|signing)?[-_]?key\.json|(?<!(?:^|\/)(?:bin|scripts?)\/)(?:tokens?|passw(?:or)?ds?|api[-_]?keys?|secrets?|credentials|vault[-_]pass(?:word)?(?:[-_]file)?|htpasswd|tfplan)|\.[^/]*[-_.](?:tokens?|passw(?:or)?ds?|api[-_]?keys?|secrets?)|([^/]*[-_.])?(?:tokens?|passw(?:or)?ds?|api[-_]?keys?|vault[-_]pass(?:word)?(?:[-_]file)?)\.txt|([^/]*[-_.])?api[-_]?keys?\.(?:json|ya?ml)|([^/]*[-_.])?token\.(?:json|pickle)|passwords?\.(?:json|ya?ml|csv|xml)|google-services\.json|googleservice-info\.plist|accesstokens\.json|msal_token_cache[^/]*|access_tokens\.db|[^/]*accesskeys\.csv|rootkey\.csv|[^/]*\.postman_(?:environment|globals)\.json|[^/]*secrets?\.(?:json|ya?ml|toml|ini|conf|cfg|properties|xml|txt)|[^/]*secrets?[-_.]values\.ya?ml|\.docker\/\.?config\.json|\.dockerconfigjson|[^/]*\.(pem|key|p8|p12|pfx|jks|keystore|ppk|pkcs12|jceks|bks|ovpn|kdbx|psafe3|keychain|keychain-db|gpg|pgp|publishsettings|cscfg)|[^/]*(?:private|secret)[^/]*\.asc|id_(?:rsa|dsa|ecdsa|ed25519|xmss)(?![^/]*\.(?:[cm]?[jt]sx?|c[jt]s|pyi?|go|rb|rs|java|kts?|cs|php|swift|scala|c|h|cc|cpp|hpp|sh)$)[^/]*|ssh_host_[^/]*key(\.pub)?|deploy[-_]?key(\.pub)?|\.ssh\/[^/]+|\.npmrc|\.pypirc|[._]netrc|\.git-credentials|\.gitcookies|\.gitconfig|\.git\/config|[^/]*\.tfvars(\.json)?|[^/]*\.tfstate(\.backup)?|[^/]*\.tfplan(\.json)?|tfplan\.json|\.terraformrc|terraform\.rc|\.cargo\/\.?(credentials|config)(\.toml)?|\.bundle\/\.?config|auth\.json|nuget\.config|gradle\.properties|local\.properties|settings(-security)?\.xml|pip\.(conf|ini)|\.yarnrc(\.yml)?|\.aws\/\.?(credentials|config)|\.kube\/\.?config|[^/]*kubeconfig(\.ya?ml)?|\.pgpass|\.my\.cnf|\.mylogin\.cnf|\.s3cfg|\.boto|\.passwd-s3fs|rclone\.conf|\.dockercfg|\.(?:[a-z0-9_-]*_)?history|\.(?:ba|z)shrc|\.(?:bash_|z)?profile|\.zshenv|\.(?:esmtp|mutt|fetchmail|msmtp)rc|sftp-config\.json|sftp\.json|\.ftpconfig|\.remote-sync\.json|sitemanager\.xml|recentservers\.xml|filezilla\.xml|wp-config\.php|localsettings\.php|secret_token\.rb|(?:local_settings|settings_local)\.py)(?:[._-](?:bak|backup|old|orig|save|sav|swp|swo|copy|tmp|temp|bk|prev)\d*|\.\d+|~|\.~\d+~)*$`,
  "iu",
);
// Copies that wrap or split the name (Finder, Windows, GNOME, Dropbox marks) and Emacs' "#name#".
const COPY_MARK = /^copy(?: \(\d+\))? of | copy(?: \d+)?(?=\.|$)| - copy(?: \(\d+\))?(?=\.|$)| \((?:\d+|(?:another |\d+(?:st|nd|rd|th) )?copy|[^()]*conflicted copy [\d-]+)\)(?=\.|$)| \d+(?=\.|$)/giu;
const EMACS_MARK = /^\.?#|#$/gu;
const MAX_UNWRAP = 4;

function unwrapCopy(path) {
  const i = path.lastIndexOf("/") + 1;
  let name = path.slice(i);
  for (let n = 0; n < MAX_UNWRAP; n += 1) {
    const next = name.replace(EMACS_MARK, "").replace(COPY_MARK, "");
    if (next === name) break;
    name = next;
  }
  return path.slice(0, i) + name;
}

const isSecretFile = (path) => SECRET_FILES.test(path) || SECRET_FILES.test(unwrapCopy(path));

// The kernel's folded(): NFKC, invisible characters dropped, NFKC again, so a fullwidth or padded name reads as itself.
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]+/gu;
const folded = (s) => s.normalize("NFKC").replace(INVISIBLE, "").normalize("NFKC");

// The kernel's denied(): a repo path, in / form, the server never reads or takes.
export const deniedByServer = (path) => isSecretFile(path) || isSecretFile(folded(path));
