/** Strings of the backup on a storage of the user's own, loaded with it. Same rules as `i18n.ts`. */
import { lang } from "./i18n";

const fr = {
  keepTitle: "Synchronisation",
  keepHint:
    "Votre identifiant et vos contacts sur un stockage à vous (GitHub, GitLab, S3, un dossier…), chiffrés ici avec pqbox avant de partir. Un autre appareil les retrouve avec le code de configuration. Jamais vos messages.",
  keepWarning:
    "Qui a le code de configuration et accès au stockage peut se faire passer pour vous. Le stockage voit votre adresse IP, quand vous ouvrez votre coffre et à peu près combien de contacts il contient, pas à qui vous parlez. Un contact supprimé sur un appareil l'est sur les autres, avec ses messages gardés.",
  keepOpen: "Configurer…",
  keepFailed: "Impossible d'ouvrir cette partie. Rechargez la page, puis réessayez.",
  keepIdentity: "votre identifiant",
  keepOther:
    "ce stockage contient un autre identifiant que celui de ce coffre : rien n'a été mélangé ni envoyé. Choisissez un autre stockage, ou effacez d'abord ce coffre",
};
export type KeepKey = keyof typeof fr;
const en: Record<KeepKey, string> = {
  keepTitle: "Sync",
  keepHint:
    "Your identifier and contacts on a storage of your own (GitHub, GitLab, S3, a folder…), encrypted here with pqbox before they leave. Another device gets them back with the setup code. Never your messages.",
  keepWarning:
    "Whoever has the setup code and access to the storage can pass for you. The storage sees your IP address, when you open your vault and roughly how many contacts it holds, not who you talk to. A contact removed on one device is removed on the others, with the messages kept there.",
  keepOpen: "Set up…",
  keepFailed: "This part could not be opened. Reload the page, then try again.",
  keepIdentity: "your identifier",
  keepOther:
    "this storage holds another identifier than this vault's: nothing was mixed or sent. Choose another storage, or erase this vault first",
};

const dicts = { fr, en } as const;

export const t = (key: KeepKey): string => dicts[lang.value][key];

/** What localkeep's panel says otherwise in hush. */
export const PANEL: Record<keyof typeof dicts, Record<string, string>> = {
  fr: {
    title: "Votre stockage",
    haveCode: "J'ai déjà fait ce réglage sur un autre appareil",
    keyWarning:
      "Gardez-la en lieu sûr : sans elle, personne ne peut ouvrir la sauvegarde, vous compris. Qui l'a, et accède au stockage, peut se faire passer pour vous.",
    setupTitle: "Un autre appareil",
    setupWarning:
      "Ce code contient les identifiants de votre stockage et la clé : qui l'a peut se faire passer pour vous et changer vos contacts. Ne le montrez qu'à vos propres appareils. Ne le donnez pas à une autre app : elle le garderait hors de votre coffre.",
  },
  en: {
    title: "Your storage",
    haveCode: "I already set this up on another device",
    keyWarning:
      "Keep it somewhere safe: without it nobody can open the backup, you included. Whoever has it, and can reach the storage, can pass for you.",
    setupTitle: "Another device",
    setupWarning:
      "This code holds your storage's credentials and the key: whoever has it can pass for you and change your contacts. Show it to your own devices only. Do not give it to another app: it would keep it outside your vault.",
  },
};
