# EVE Fit Check

A small tool that runs on your own PC and shows which of your EVE Online characters can fly a pasted fit, what skills the others are missing, and what each account is training.

- Paste a fit (EFT format, multibuy, or plain item names) and see who can fly it.
- For characters that cannot: missing skills, skill points needed, and Large Skill Injectors needed.
- Skill level slider (Can fly / at least III / IV / V) and − / + buttons to set the level you want per skill.
- Optional skills: a collapsible list of skills that improve the fit without being required; + adds one to the check.
- Saved fits grouped by ship class and ship, stored in the `data` folder so every browser on the PC sees them.
- Skills overview across all characters.
- Training tab: per account, who is training, time left for the whole queue, and when it ends.

Everything stays on your PC. The tool talks to EVE's own servers, plus one public EVE reference site (EVE Ref) for game data, and can only read skills and skill queues.

## What you need

| Item | Detail |
| --- | --- |
| Windows PC | The start file is a Windows `.bat`. Mac and Linux work with one manual command (see Step 4). |
| Node.js | Free. Version 24 or newer; the tool was built and tested on 24. |
| An EVE Online account | Used to log in to the EVE developer site and to add your characters. |
| A web browser and internet | The tool reads skills from EVE's servers. |
| Port 3210 free | Only matters if another program on your PC already uses it. |

Setup takes about 15 minutes and is done once.

## Step 1: Install Node.js

1. Open [nodejs.org](https://nodejs.org) and download the Windows installer marked **LTS**.
2. Run the installer and accept the defaults.
3. Check it worked: press the Windows key, type `cmd`, press Enter, then type `node --version` and press Enter.
4. You should see a version number such as `v24.19.0`. If you see "not recognized", restart the PC and try again.

## Step 2: Download the tool

1. On this page, click the green **Code** button, then **Download ZIP**.
2. Extract the ZIP to a place you will keep it, for example `C:\Tools\fit-check`.
3. Open the folder and check it contains `start.bat`, `server.js` and `index.html`.

## Step 3: Create your EVE developer application

EVE only shares skills with a registered application, so each person registers their own. It is free. Button names on the EVE site may differ slightly from the ones below.

1. Open [developers.eveonline.com/applications](https://developers.eveonline.com/applications) and log in with your EVE account.
2. Click the button to create a new application.
3. Fill in the form with these values:

   | Field | Value |
   | --- | --- |
   | Name | Anything, for example `Fit Check` |
   | Description | Anything, for example `Personal skill checker` |
   | Connection type | Authentication & API Access |
   | Scopes (permissions) | `esi-skills.read_skills.v1` and `esi-skills.read_skillqueue.v1` |
   | Callback URL | `http://localhost:3210/callback` |

4. Create the application, then open it.
5. Copy the **Client ID**. Leave the **Secret Key** alone: the tool does not use it, and it should not be pasted anywhere.

The callback URL must match exactly, including `http` (not `https`) and no slash at the end.

## Step 4: Start the tool

1. Double-click `start.bat` in the folder.
2. A black window opens and stays open. That window is the tool; closing it stops the tool.
3. Your browser opens `http://localhost:3210`. If the page is blank or shows an error, wait two seconds and reload.
4. If Windows shows a blue "Windows protected your PC" box, click **More info**, then **Run anyway**.

On Mac or Linux, open a terminal in the folder, run `node server.js`, and open `http://localhost:3210` in a browser yourself.

## Step 5: Enter the Client ID and add characters

1. In the tool, click the **Characters** tab. A panel named **One-time setup** is shown.
2. Paste the Client ID from Step 3 into the **Client ID** box and click **Save**.
3. Click **+ Add character**. The EVE login page opens.
4. Log in, choose one character, and approve the request. It asks to read skills and the skill queue only.
5. You are sent back to the tool and the character appears in the list with its skill points.
6. Repeat from point 3 for every character. Each character is added separately, including characters on the same account.
7. For a character on another account, choose "log in with a different account" on the EVE login page.

If the login ends with an error about the callback or redirect, the Callback URL in Step 3 does not match `http://localhost:3210/callback` exactly.

## Step 6: Label accounts and check a fit

1. On the **Characters** tab, type an account name in the **Account label** box of each character, for example `Main`. Give characters on the same account the same label. EVE does not tell the tool which account a character is on, so this is typed by hand.
2. In the EVE client, open a fit in the fitting window and copy it to the clipboard. A fit copied from Pyfa or a website in EFT format also works.
3. In the tool, click the **Fit check** tab and paste the fit into the **Paste a fit** box. The check runs as soon as you paste.
4. Read the result: **Can fly** lists characters with every skill, **Cannot fly** lists the rest with the skill points missing and the number of Large Skill Injectors needed.
5. Click a character under **Cannot fly** to see the missing skills, or **Skills** to see every skill the fit uses for that character.
6. Click **Save fit** to keep the fit in the saved list, grouped by ship class and ship.

## Using it afterwards

- Start it with `start.bat` each time. Characters and the Client ID are remembered.
- Click **Refresh skills** at the top right after training or injecting skills. EVE can take about two minutes to show a change.
- Skill points of a skill still in training are only updated by EVE when the character logs in to the game.

## Privacy

- Everything stays on your PC. The tool talks to EVE's own servers. Once, on first use, it also downloads public game data (which skills improve which modules) from ref-data.everef.net; nothing about you or your characters is sent there.
- The `data` folder (created on first start) holds your EVE login tokens, unencrypted. Never send that folder to anyone.
- The tool can only read skills and skill queues. It cannot change anything on your characters.
- To remove the tool's access, delete the `data` folder, or revoke the application under third-party applications in EVE account management.

## If something goes wrong

| Problem | Fix |
| --- | --- |
| Black window closes at once, or says `node` is not recognized | Node.js is not installed or the PC needs a restart (Step 1). |
| Browser says the site cannot be reached | The black window is not running. Start `start.bat` again and reload. |
| Login fails with a callback or redirect error | Callback URL in the EVE application must be exactly `http://localhost:3210/callback`. |
| A character shows "Queue not shared" | The skill queue scope was missing when it was added. Add the scope in the EVE application, then add the character again. |
| Items listed as "Not recognised" under a fit | The name is misspelled or not in English. The rest of the fit is still checked. |
| A character shows a red error after a long break | Its login expired. Click **+ Add character** and log that character in again. |
