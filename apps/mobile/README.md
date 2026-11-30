# Online Cook Portal mobile shell

This Expo SDK 58 app starts with synthetic fixtures. Run the following from the workspace root with Node 24.

```sh
npm ci
npm run start -w @sah/mobile
```

Open the development app in a compatible Expo Go client or simulator. The first screen shows the fixture API build and Maryland sandbox market. Choose a persona to open Home. Use **Switch persona** to clear the in-memory session, or use the language button on either screen to switch between English and Arabic.

When the local sandbox API provides the W1 routes, set `EXPO_PUBLIC_API_URL` for development.

```sh
EXPO_PUBLIC_API_URL=http://localhost:3000 npm run ios -w @sah/mobile
EXPO_PUBLIC_API_URL=http://10.0.2.2:3000 npm run android -w @sah/mobile
```

The opt-in origin supports localhost, loopback and the Android emulator host alias. Physical devices can use the default local fixtures. Selecting a real sandbox API on a physical device requires a reachable loopback connection on that device. Release builds omit the sandbox screens and transport. Arabic copy is draft pending bilingual approval before live use.

```sh
npm test -w @sah/mobile
npm run typecheck -w @sah/mobile
```
