import fs from 'node:fs';
import path from 'node:path';

if (process.env.NANER_ISOLATED_APK !== '1') throw Error('Explicit isolated QA build required');
if (process.env.GITHUB_REF && process.env.GITHUB_REF !== 'refs/heads/fix/naner-gps-consent-isolated-qa') throw Error('Wrong QA branch');
const project = 'demo-danduli-gps-qa';
const appId = 'com.e2.danduli.gpsqa';
const java = 'android/app/src/main/java/com/e2/danduli/';
const replace = (file, a, b) => {
  const s=fs.readFileSync(file,'utf8');
  if (!s.includes(a)) throw Error('QA build anchor missing: '+file);
  fs.writeFileSync(file,s.replace(a,b));
};
const insertImport = (file, from, names) => replace(file, 'import { ', 'import { '+names+', ');
const core='src/lib/firebaseCore.ts';
const coreText=fs.readFileSync(core,'utf8');
if (!coreText.includes("projectId: 'meluni-f4e00'")) throw Error('Firebase config changed');
fs.writeFileSync(core, "import { getApps, initializeApp } from 'firebase/app';\nexport const firebaseApp = getApps()[0] ?? initializeApp({ apiKey:'demo-key', projectId:'"+project+"', authDomain:'localhost', storageBucket:'"+project+".appspot.com', appId:'demo-app' });\n");
const auth='src/lib/firebaseAuth.ts';
insertImport(auth,'firebase/auth','connectAuthEmulator');
replace(auth,'export const auth = getAuth(firebaseApp);',"export const auth = getAuth(firebaseApp);\nconnectAuthEmulator(auth, 'http://127.0.0.1:9099', {disableWarnings:false});\nauth.settings.appVerificationDisabledForTesting = true;");
const db='src/lib/firebase.ts';
replace(db,'import { clearIndexedDbPersistence,','import { connectFirestoreEmulator, clearIndexedDbPersistence,');
replace(db,': { ignoreUndefinedProperties: true });',": { ignoreUndefinedProperties: true });\nconnectFirestoreEmulator(db, '127.0.0.1', 8080);");
const storage='src/lib/firebaseStorage.ts';
insertImport(storage,'firebase/storage','connectStorageEmulator');
replace(storage,'export const storage = getStorage(firebaseApp);',"export const storage = getStorage(firebaseApp);\nconnectStorageEmulator(storage, '127.0.0.1', 9199);");
const upload='src/lib/backgroundLocationUpload.ts';
const uploadSource=fs.readFileSync(upload,'utf8');
const functionsRoot='http://127.0.0.1:5001/'+project+'/asia-northeast3/';
const localUpload=uploadSource.replaceAll('https://asia-northeast3-meluni-f4e00.cloudfunctions.net/', functionsRoot);
if (localUpload===uploadSource) throw Error('Missing location endpoints');
fs.writeFileSync(upload,localUpload.replace("method: 'POST',","method: 'POST',\n    redirect: 'error',"));
const cfg='capacitor.config.ts';
replace(cfg,"appId: 'com.e2.danduli',","appId: '"+appId+"',");
replace(cfg,"appName: '나너',","appName: '나너 GPS QA',");
replace(cfg,"androidScheme: 'https',","androidScheme: 'http',");
replace('android/app/build.gradle','applicationId "com.e2.danduli"','applicationId "'+appId+'"');
replace('android/app/src/main/res/values/strings.xml','<string name="app_name">나너</string>','<string name="app_name">나너 GPS QA</string>');
replace('android/app/src/main/res/values/strings.xml','<string name="title_activity_main">나너</string>','<string name="title_activity_main">나너 GPS QA</string>');
for(const file of ['AppIconPlugin.java','LauncherRepairReceiver.java']) replace(java+file,'packageName + "." + component','"com.e2.danduli." + component');
// These changes are made ONLY in the disposable QA checkout. Production
// credentials still require HTTPS; the QA copy accepts exactly one local URL.
const endpoint=functionsRoot+'uploadBackgroundLocation';
for (const file of ['BackgroundLocationCredentials.java','BackgroundLocationPlugin.java']) replace(java+file,'!endpoint.startsWith("https://")','!endpoint.equals("'+endpoint+'")');
replace(java+'BackgroundLocationUploader.java','!"https".equalsIgnoreCase(url.getProtocol())','!credentials.endpoint.equals("'+endpoint+'")');
replace(java+'BackgroundLocationUploader.java','connection.setConnectTimeout(CONNECT_TIMEOUT_MS);','connection.setInstanceFollowRedirects(false);\n            connection.setConnectTimeout(CONNECT_TIMEOUT_MS);');
const native='src/lib/native.ts';
replace(native,"const [{ LocalNotifications }, { PushNotifications }] = await Promise.all([\n      import('@capacitor/local-notifications'),\n      import('@capacitor/push-notifications'),\n    ]);","const { LocalNotifications } = await import('@capacitor/local-notifications');");
replace(native,"    let push = await PushNotifications.checkPermissions();\n    if (push.receive !== 'granted') push = await PushNotifications.requestPermissions();\n    if (push.receive === 'granted') await PushNotifications.register();","    // Isolated QA APK never registers native FCM.");
fs.rmSync('android/app/google-services.json',{force:true});
const manifest='android/app/src/main/AndroidManifest.xml';
replace(manifest,'android:allowBackup="false"','android:allowBackup="false"\n        android:networkSecurityConfig="@xml/gps_qa_network"');
fs.mkdirSync('android/app/src/main/res/xml',{recursive:true});
fs.writeFileSync('android/app/src/main/res/xml/gps_qa_network.xml','<?xml version="1.0" encoding="utf-8"?>\n<network-security-config><base-config cleartextTrafficPermitted="false"><trust-anchors /></base-config><domain-config cleartextTrafficPermitted="true"><domain>127.0.0.1</domain><domain>localhost</domain></domain-config></network-security-config>\n');
const csp="default-src 'self'; script-src 'self' 'unsafe-inline' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http://127.0.0.1:9199; font-src 'self' data:; connect-src 'self' http://127.0.0.1:9099 http://127.0.0.1:8080 http://127.0.0.1:9199 http://127.0.0.1:5001; frame-src 'self'; worker-src 'self' blob:; media-src 'self' data: blob: http://127.0.0.1:9199; object-src 'none'; base-uri 'self'; form-action 'self'";
const tag='<meta http-equiv="Content-Security-Policy" content="'+csp+'">';
replace('index.html','<head>','<head>\n    '+tag);
// Local HTML such as the map iframe receives the same policy; remote maps
// intentionally do not load. No real GPS data is sent outside the PC.
const walk=dir=>{for(const ent of fs.readdirSync(dir,{withFileTypes:true})){const file=path.join(dir,ent.name);if(ent.isDirectory())walk(file);else if(file.endsWith('.html')){const html=fs.readFileSync(file,'utf8');if(!/<head(?:\s[^>]*)?>/i.test(html))throw Error('No head: '+file);fs.writeFileSync(file,html.replace(/<head(?:\s[^>]*)?>/i,m=>m+'\n'+tag));}}};
walk('public');
console.log('Isolated GPS QA source prepared for '+appId+' / '+project);
