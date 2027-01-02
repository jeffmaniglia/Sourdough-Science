# Sourdough Calculator

Works out ingredient weights, levain build and fermentation timing for sourdough, then tracks each bake so you can see what worked.

## Install

### Unraid

Install **Sourdough-Calculator** from Community Applications, then open its web page. To try it before it's listed there, go to Docker > Add Container and fill in the image `ghcr.io/jeffmaniglia/sourdough-science:latest`, port 3000, and folders for `/data` and `/backups`.

### Docker

```
docker run -d --name sourdough --restart unless-stopped -p 3000:3000 \
  -e PUID=1000 -e PGID=1000 \
  -v ./data:/data -v ./backups:/backups \
  ghcr.io/jeffmaniglia/sourdough-science:latest
```

Or use `docker compose up -d` with the included `docker-compose.yml`.

### Without Docker

Needs Node 20 or newer. Run `npm install`, then `npm start`, and open http://localhost:3000. Data is stored in `data/`.

## First use and accounts

The first account is the administrator. Creating it needs a setup code, which is in the app's log: on Unraid, click the container's icon and choose **Logs**; elsewhere, run `docker logs <name>`. The code changes each time the app starts, until the account exists. To choose your own, set `SETUP_CODE`.

Only administrators can create accounts. They add people on the Account page and give them a starting password, which the person can change later. Nobody can sign up on their own.

### Two-step sign-in for administrators

An administrator has to turn on two-step sign-in on the Account page before managing people or downloading the server backup. After that, signing in takes a password and a code from an authenticator app. Those tools also lock again after 15 minutes, so a phone or computer left signed in can't be used to change accounts. Administrator passwords need at least 12 characters.

Save the recovery codes you're shown. If you lose both your phone and the codes:

```
docker exec -it Sourdough-Calculator node manage.js reset-two-step <username>
```

Two-step keys are left out of backups, so after restoring a whole server, administrators sign in with their password and set it up again.

Each person sees only their own recipes, bakes, starters and flours, plus anything others choose to share. Whoever runs the server can reach the database and its backups, so let people know that.

If an administrator forgets their password:

```
docker exec -it Sourdough-Calculator node manage.js reset-password <username>
```

Use your container's name. Without Docker, run `node manage.js reset-password <username>`.

## Access from outside your home

Don't forward the port on your router: the app itself speaks plain HTTP, so passwords would travel unencrypted. Use a VPN such as Tailscale, or put it behind something that adds HTTPS, such as Cloudflare Tunnel, Nginx Proxy Manager or SWAG. Create the administrator account and turn on two-step sign-in before making it reachable.

## Backups

If anything has changed, the whole server is backed up daily to the backup folder, and the newest 30 are kept. To get them by email every week too, set `SMTP_HOST`, `SMTP_USER`, `SMTP_PASS` and `BACKUP_EMAIL_TO`. If the zip is over 18 MB, photos are left out of the email. Without Docker, copy `.env.example` to `.env` for these settings; pointing `BACKUP_DIR` at an iCloud Drive folder gets them into iCloud.

Backups aren't encrypted. They contain everyone's data, and passwords only as salted hashes.

- **One person's data:** anyone can download their own from the Backup page and restore it there, on this server or another.
- **The whole server:** stop the app, take `sourdough.db` out of the backup zip, and put it in the data folder in place of the current one. Delete `sourdough.db-wal` and `sourdough.db-shm` if they're there, then start the app.

## Feedback

Please report bugs and ideas at https://github.com/jeffmaniglia/Sourdough-Science/issues, or from the app's Feedback page.

### Posting feedback to GitHub

With a GitHub token, people can send feedback without a GitHub account, and each message becomes an issue. Without one, the Feedback page sends them to GitHub to post it themselves.

1. On GitHub, go to Settings > Developer settings > Personal access tokens > **Fine-grained tokens**, and generate one.
2. Under Repository access, choose **Only select repositories** and pick the one to post to. Under Permissions, set **Issues** to **Read and write**. Leave everything else off.
3. Put the token in `GITHUB_FEEDBACK_TOKEN` and restart the app. To post to a repository other than this one, set `GITHUB_FEEDBACK_REPO` to `owner/name`.

Issues appear under the account that made the token, and are public if the repository is. The sender's name is never posted, but administrators can see who sent what on the Feedback page. If GitHub can't be reached, or the token has expired, feedback is kept and tried again every hour. Each person can send 10 a day.

## How it calculates

- Hydration and salt are percentages of all flour, including flour in the levain.
- Levain % is levain weight against the flour added to the dough, which is how most recipes state "20% starter".
- Prediction sources and their limits are listed on the Backup page and in `public/calc.js`.
- Predictions adjust to your starter from bakes with bulk start, bulk end, dough temperature and rise logged.

## Test

```
npm test
```

## Design and Recipe

The calculator has a timeline at the top and two tabs below it. **Design** holds everything you choose: the flour, water, levain, temperatures, folds and oven. **Recipe** holds what that works out to: the weights for each stage, timing and baking. The timeline and Recipe update as you change Design, and its tab shows when something needs fixing or has a warning. Printing always prints the recipe.

## Planning when the bread is ready

Set the day and time you want the bread, and the calculator's timeline works back to when to feed the levain. Ready means baked and cooled for 2 hours, or a day for mostly-rye bread. To fit another step to your day, choose it under Plan around, or select its point. A recipe only keeps a weekday and time, and numbers the days if it runs past a week. Starting a bake asks for the date, and suggests the first one that leaves enough time. Choose any date, however far ahead, or in the past for a dough you've already made.

On a bake's page, select any point and choose **Plan for this time** to set a date and time for it. Before you've logged anything, the whole timeline moves. After that, logged steps stay put and the time in the fridge changes to fit. A note tells you if the plan is too tight or too long for the dough.

## Two ways to enter a dough

- **Percentages** plans a dough from a target weight.
- **Weights** takes the grams you used and works out the percentages. Use it for a dough you've already started or a past bake.

## Putting the dough together

Ingredients are grouped by stage: the levain, the autolyse, then the dough mix, each with exact weights. On a bake's page, each ingredient's planned amount sits next to a box for what you really used. Leave a box blank if you followed the plan. The section for the next step on the timeline opens by itself, and the rest stay minimized until you select them.

## Reviewing a bake

Once you log the bake, a section called The verdict opens. It holds your measurements, scores, notes, photos and what to change next time. You can open it earlier, for example to enter the dough temperature during bulk. Choose **Examples** beside Crumb, Oven spring or Crust to see what each score from 1 to 5 looks like, or beside Proofing to compare underproofed, just right and overproofed crumb.

## Stretching and folding

The usual plan is 4 sets, 30 minutes apart, which takes the first two hours after kneading. Log Mix and knead dough when you finish kneading, as the folds and bulk count from then. Choose another schedule in the calculator, or on a bake's page to change just that bake. Log the time of the last fold on the bake, and compare how different schedules turned out under What works. Folding doesn't change the predicted bulk time.

## Altitude and oven

Altitude and oven type are set once, on the calculator, and apply to every recipe. They adjust the suggested oven setting, bake time, the loaf temperature to aim for, and bulk time. Each bake keeps the values it was logged with.

For each recipe, enter the temperature you set your own oven to, or leave it blank to use the suggestion for your altitude. If the recipe was written for sea level, tick "Convert the oven temperature from a sea-level recipe", enter its temperature, and the app works out yours.

To bake differently once, use the Bake section on the bake's page. Change the oven setting, pot or stone, or the fan, and that bake's time updates. The recipe doesn't change.

## Planning from goal times

In the Levain section, switch "Plan it by" to **Goal times** and enter when you want the levain to peak and how long bulk should take. The app works out the feeding ratio and levain amount, and keeps them matched if you change the temperature or anything else.

## Starters

The Starters page tracks each starter's age, storage, feeding flour, last feeding and notes. Pick a starter in a recipe's Levain section and its timing is learned from its own bakes.

To teach the calculator how fast your levain is, log when you fed it and when you mixed the dough, then answer "Had the levain peaked when you mixed?" in the Dough mix section. Yes counts the mixing time as the peak. If you mixed early or aren't sure, say so. That leaves the bake out of your starter's timing. Untick the box there to count its bulk time anyway, or tick it to leave out any other bake.

### Feeding reminders

Set "Feed every" on a starter to see when it's next due. For a reminder, choose **Add to calendar** on the Starters page, pick how often and when to start, and add the repeating event to Apple Calendar or Outlook. For Google Calendar, import the downloaded file on a computer, or add your Google account to the iPhone's Calendar app and pick that calendar. Your calendar does the reminding, so the app doesn't need to be running. The event keeps its own schedule; change or delete it in your calendar.

## Sharing with others on your server

Recipes, bakes and starters are private until you open one and choose **Share**. Everyone with an account on your server can then see it under Community, including later changes, until you stop sharing. Nothing is visible without signing in. "See what they see" shows exactly what would be shared. Starter notes, feeding times and reminders are never shared. Administrators can stop something being shared. Restoring your own backup makes everything private again.

Choose **Save a copy** on someone's recipe to make it your own. Starters work at different speeds, so the same amounts can take you longer or shorter than they took them. Keep the timing, and the app changes how much levain goes in and how it's fed to suit your starter. Or keep the amounts and let the timing change. An oven temperature is converted for your altitude. The same choice appears when you change the starter on any recipe.

## Flours

The Flours page lists built-in and saved flours by brand. Add as many flours as you like to a brand, entering protein as a percentage or from the nutrition label. They appear in every flour menu. Recipes and starters keep their own copy, so editing or deleting a flour doesn't change them.

## Recipes and bakes

A recipe is your ideal, and it changes over time. Starting a bake copies the recipe as that bake's plan. On the bake's page, give the bake its own name, enter what you really weighed, and compare planned with actual. Predictions and "What works" use the actual amounts. Under "Next time", tick what should carry over and choose Update recipe. To keep the original as it is, choose Create new recipe instead, which makes a separate recipe from what this bake used. The recipe keeps a dated list of its changes; earlier bakes keep their own record.

## License

MIT. See [LICENSE](LICENSE).
