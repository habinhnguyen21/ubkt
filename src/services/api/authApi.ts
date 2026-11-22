import type { User, PhanCongDiaBan, DiaBanRecord, NhatKy } from '../../types';
import { centralDataService } from '../centralDataService';
import { deriveAllOfficerFields } from '../../utils/diaBanSync';
import {
  auth,
  db as firestoreDb,
  functions,
  IS_CLOUD_FUNCTIONS_ENABLED,
  usernameToAuthEmail,
  provisionFirebaseUserForStaff,
} from '../firebase';
import { httpsCallable } from 'firebase/functions';
import {
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut,
  updatePassword,
  EmailAuthProvider,
  reauthenticateWithCredential,
  setPersistence,
  browserLocalPersistence,
  browserSessionPersistence,
} from 'firebase/auth';
import { doc, getDoc, getDocs, collection, setDoc, deleteDoc, serverTimestamp } from 'firebase/firestore';
import {
  verifyPasswordClient,
  INITIAL_SEED_ADMIN_HASH,
  sanitizeUserForCloud,
  stripSecretsFromUser,
  validatePasswordPolicy,
} from '../../utils/passwordCrypto';
import { sessionStore } from '../../utils/sessionStore';
import { indexedDbStorage } from '../indexedDbStorage';
import { mockInvoke, registerMockCommands, requestApi, saveMockDb, type MockDb } from './core';

/**
 * Tra cứu người dùng đồng bộ từ bộ nhớ cục bộ (db.users) và Firestore Cloud
 * theo thứ tự ưu tiên chặt chẽ:
 * 1. Khớp ID (user_id, originalId, firebaseUid)
 * 2. Khớp Tên đăng nhập (case-insensitive)
 * 3. Khớp Họ và tên
 * 4. Truy vấn trực tiếp Firestore users/{id} và query collection('users')
 */
export async function resolveUserFromDbOrCloud(
  db: MockDb,
  identifiers: {
    user_id?: string;
    originalId?: string;
    ten_dang_nhap?: string;
    firebaseUid?: string;
    ho_ten?: string;
  }
): Promise<{ user: User & { mat_khau?: string; mat_khau_hash?: string }; userIndex: number } | null> {
  const targetId = (identifiers.user_id || '').trim();
  const origId = (identifiers.originalId || '').trim();
  const normUsername = (identifiers.ten_dang_nhap || '').trim().toLowerCase();
  const targetUid = (identifiers.firebaseUid || '').trim();
  const targetName = (identifiers.ho_ten || '').trim().toLowerCase();

  // 1. Tìm trong db.users theo ID, Firebase UID hoặc Username
  const matchUser = (u: User) => {
    const uId = (u.id || '').trim();
    const uUid = (u.firebaseUid || '').trim();
    const uName = (u.ten_dang_nhap || '').trim().toLowerCase();

    // Khớp ID trực tiếp
    if (targetId && (uId === targetId || uUid === targetId)) return true;
    if (origId && (uId === origId || uUid === origId)) return true;
    if (targetUid && (uId === targetUid || uUid === targetUid)) return true;

    // Khớp username
    if (normUsername && uName === normUsername) return true;

    return false;
  };

  let idx = db.users.findIndex(matchUser);
  if (idx !== -1) {
    return { user: db.users[idx] as any, userIndex: idx };
  }

  // Khớp theo họ tên nếu có
  if (targetName) {
    idx = db.users.findIndex((u) => (u.ho_ten || '').trim().toLowerCase() === targetName);
    if (idx !== -1) {
      return { user: db.users[idx] as any, userIndex: idx };
    }
  }

  // 2. Tra cứu từ Firestore nếu chưa thấy trong db.users
  try {
    let snap: any = null;
    const candidates = [targetId, origId, targetUid].filter((id) => id && id.length >= 10);
    for (const id of candidates) {
      const s = await getDoc(doc(firestoreDb, 'users', id)).catch(() => null);
      if (s && s.exists()) {
        snap = s;
        break;
      }
    }

    if (!snap && normUsername) {
      const allDocs = await getDocs(collection(firestoreDb, 'users')).catch(() => null);
      if (allDocs) {
        const found = allDocs.docs.find(
          (d) => String(d.data().ten_dang_nhap || '').trim().toLowerCase() === normUsername
        );
        if (found) snap = found;
      }
    }

    if (!snap && targetName) {
      const allDocs = await getDocs(collection(firestoreDb, 'users')).catch(() => null);
      if (allDocs) {
        const found = allDocs.docs.find(
          (d) => String(d.data().ho_ten || '').trim().toLowerCase() === targetName
        );
        if (found) snap = found;
      }
    }

    if (snap) {
      const data = snap.data() as User;
      const foundUser: User = {
        ...data,
        id: snap.id,
        firebaseUid: data.firebaseUid || (snap.id.length >= 20 ? snap.id : undefined),
      };
      // Đưa vào db.users để đồng bộ
      const existingIdx = db.users.findIndex(
        (u) => u.id === foundUser.id || (normUsername && u.ten_dang_nhap?.toLowerCase() === normUsername)
      );
      if (existingIdx !== -1) {
        db.users[existingIdx] = foundUser;
        return { user: db.users[existingIdx] as any, userIndex: existingIdx };
      } else {
        db.users.push(foundUser);
        return { user: foundUser as any, userIndex: db.users.length - 1 };
      }
    }
  } catch (err) {
    console.warn('[Auth] Lỗi tra cứu người dùng từ Firestore:', err);
  }

  return null;
}

registerMockCommands({
  login: async (db, args) => {
    const { req } = args as { req: { ten_dang_nhap: string; mat_khau: string; ghi_nho?: boolean } };
    const normalizedU = (req.ten_dang_nhap || '').trim().toLowerCase();
    if (!normalizedU || !req.mat_khau) {
      throw new Error('Tên đăng nhập hoặc mật khẩu không chính xác');
    }

    sessionStore.setLoggingIn(true);
    try {
      if (typeof window !== 'undefined') {
        try {
          const persistence = req.ghi_nho
            ? browserLocalPersistence
            : browserSessionPersistence;
          await setPersistence(auth, persistence);
        } catch (pErr) {
          console.warn('[Auth] Không thể thiết lập persistence cho Firebase Auth:', pErr);
        }
      }

      const authEmail = usernameToAuthEmail(normalizedU);
      const legacyUser = db.users.find(
        (u) => u.ten_dang_nhap.toLowerCase() === normalizedU
      ) as (User & { mat_khau?: string; mat_khau_hash?: string }) | undefined;

      if (legacyUser && legacyUser.trang_thai === 0) {
        throw new Error('Tài khoản đang bị tạm khóa. Vui lòng liên hệ Quản trị viên');
      }

      // Khởi tạo trước Session ID để đồng bộ ngay khi đăng nhập
      const sessionId = sessionStore.generateSessionId();
      sessionStore.setSessionId(sessionId);

      let firebaseUser = null;

      try {
        const cred = await signInWithEmailAndPassword(auth, authEmail, req.mat_khau);
        firebaseUser = cred.user;
      } catch (authErr: any) {
        const code = authErr?.code || '';
        const isNotFoundOrInvalid =
          code === 'auth/user-not-found' ||
          code === 'auth/invalid-credential' ||
          code === 'auth/invalid-login-credentials';

        if (isNotFoundOrInvalid) {
          // Thử đăng nhập bằng mật khẩu khởi tạo tạm thời 'Ubkt@2026!' do Admin cấp sẵn
          try {
            const fallbackCred = await signInWithEmailAndPassword(auth, authEmail, 'Ubkt@2026!');
            await updatePassword(fallbackCred.user, req.mat_khau).catch(() => { });
            firebaseUser = fallbackCred.user;
          } catch {
            // Không phải mật khẩu mẫu, tiếp tục kiểm tra theo legacyUser
          }
        }

        if (!firebaseUser && isNotFoundOrInvalid) {
          let isLegacyValid = false;
          if (legacyUser?.mat_khau_hash) {
            isLegacyValid = await verifyPasswordClient(req.mat_khau, legacyUser.mat_khau_hash);
          } else if (legacyUser?.mat_khau) {
            const legacyVal = String(legacyUser.mat_khau);
            if (
              legacyVal.startsWith('$2a$') ||
              legacyVal.startsWith('$2b$') ||
              legacyVal.startsWith('$2y$') ||
              legacyVal.startsWith('pbkdf2$')
            ) {
              isLegacyValid = await verifyPasswordClient(req.mat_khau, legacyVal);
            } else if (legacyVal === req.mat_khau) {
              isLegacyValid = true;
            }
          } else if (
            legacyUser?.ten_dang_nhap.toLowerCase() === 'admin' &&
            legacyUser.must_change_password &&
            !legacyUser.mat_khau_hash &&
            !legacyUser.mat_khau
          ) {
            isLegacyValid = await verifyPasswordClient(req.mat_khau, INITIAL_SEED_ADMIN_HASH);
          } else {
            // Người dùng trong hệ thống nhưng chưa được tạo trên Firebase Auth:
            // Thử tự động tạo tài khoản trên Firebase Auth với mật khẩu người dùng vừa nhập
            isLegacyValid = true;
          }

          if (isLegacyValid) {
            try {
              const createdCred = await createUserWithEmailAndPassword(
                auth,
                authEmail,
                req.mat_khau
              );
              firebaseUser = createdCred.user;
            } catch (createErr: any) {
              const createCode = createErr?.code || '';
              if (createCode === 'auth/email-already-in-use') {
                // Đã tồn tại trên Firebase Auth, thử lại một lần nữa với mật khẩu tạm 'Ubkt@2026!'
                try {
                  const fallbackCred = await signInWithEmailAndPassword(auth, authEmail, 'Ubkt@2026!');
                  await updatePassword(fallbackCred.user, req.mat_khau).catch(() => { });
                  firebaseUser = fallbackCred.user;
                } catch {
                  throw new Error('Tên đăng nhập hoặc mật khẩu không chính xác');
                }
              } else if (createCode === 'auth/weak-password') {
                throw new Error('Mật khẩu quá ngắn (yêu cầu tối thiểu 6 ký tự trên Firebase Auth)');
              } else {
                console.warn('[Auth] Không thể tạo tài khoản tự động trên Firebase Auth:', createErr);
              }
            }
          }
        }

        if (!firebaseUser) {
          if (code === 'auth/too-many-requests') {
            throw new Error(
              'Tài khoản này đã nhập sai mật khẩu quá nhiều lần. Vui lòng thử lại sau 15 phút.'
            );
          }
          throw new Error('Tên đăng nhập hoặc mật khẩu không chính xác');
        }
      }

      const uid = firebaseUser.uid;
      const now = new Date().toISOString();

      let userProfile: User | null = null;
      try {
        const userDocSnap = await getDoc(doc(firestoreDb, 'users', uid));
        if (userDocSnap.exists()) {
          userProfile = sanitizeUserForCloud({
            ...(userDocSnap.data() as User),
            id: uid,
            firebaseUid: uid,
          }) as User;
        }
      } catch (readErr) {
        console.warn('[Auth] Không thể đọc trực tiếp users/{uid}, kiểm tra dữ liệu di trú:', readErr);
      }

      if (!userProfile) {
        const oldId = legacyUser?.id;
        userProfile = {
          id: uid,
          firebaseUid: uid,
          ten_dang_nhap: legacyUser?.ten_dang_nhap || normalizedU,
          ho_ten:
            legacyUser?.ho_ten ||
            (normalizedU === 'admin' ? 'Quản trị viên Hệ thống' : normalizedU),
          vai_tro: legacyUser?.vai_tro || (normalizedU === 'admin' ? 'ADMIN' : 'BIEN_TAP'),
          chuc_danh:
            legacyUser?.chuc_danh ||
            (normalizedU === 'admin' ? 'Chủ nhiệm UBKT' : 'Chuyên viên UBKT'),
          don_vi_id: legacyUser?.don_vi_id || null,
          pham_vi_quan_ly: legacyUser?.pham_vi_quan_ly || null,
          trang_thai: legacyUser?.trang_thai ?? 1,
          must_change_password: legacyUser?.must_change_password ?? false,
          created_at: legacyUser?.created_at || now,
          updated_at: now,
        };

        try {
          await setDoc(doc(firestoreDb, 'users', uid), sanitizeUserForCloud(userProfile), { merge: true });
          if (oldId && oldId !== uid) {
            const oldPcSnap = await getDoc(doc(firestoreDb, 'phan_cong_dia_ban', oldId)).catch(
              () => null
            );
            if (oldPcSnap && oldPcSnap.exists()) {
              const pcData = oldPcSnap.data();
              await setDoc(doc(firestoreDb, 'phan_cong_dia_ban', uid), {
                ...pcData,
                id: uid,
                user_id: uid,
                updated_at: now,
              }).catch(() => { });
              await deleteDoc(doc(firestoreDb, 'phan_cong_dia_ban', oldId)).catch(() => { });
            }
            await deleteDoc(doc(firestoreDb, 'users', oldId)).catch(() => { });
          }
        } catch (migErr) {
          console.warn('[Auth] Lưu hồ sơ di trú users/{uid}:', migErr);
        }
      }

      if (userProfile.trang_thai === 0) {
        await signOut(auth).catch(() => { });
        throw new Error('Tài khoản đang bị tạm khóa. Vui lòng liên hệ Quản trị viên');
      }

      const cleanProfile = stripSecretsFromUser(userProfile) as User;
      const existingIdx = db.users.findIndex(
        (u) => u.id === uid || u.ten_dang_nhap.toLowerCase() === normalizedU
      );
      if (existingIdx !== -1) {
        db.users[existingIdx] = cleanProfile;
      } else {
        db.users.push(cleanProfile);
      }
      saveMockDb(db);

      const idToken = await firebaseUser.getIdToken();
      const userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : 'Unknown Device';

      try {
        await setDoc(
          doc(firestoreDb, 'users', uid),
          {
            ...sanitizeUserForCloud(userProfile),
            id: uid,
            firebaseUid: uid,
            activeSessionId: sessionId,
            lastLoginDevice: userAgent,
            lastActiveAt: serverTimestamp(),
          },
          { merge: true }
        );
      } catch (sessionErr) {
        console.warn('[Auth] Không thể cập nhật activeSessionId lên Firestore (chế độ offline):', sessionErr);
      }

      // Lưu ngay phiên làm việc vào sessionStore trước khi kết thúc hàm login
      sessionStore.saveSession(cleanProfile, idToken, Boolean(req.ghi_nho), sessionId);

      if (typeof (auth as any).authStateReady === 'function') {
        await (auth as any).authStateReady().catch(() => { });
      }

      return {
        user: cleanProfile,
        token: idToken,
        sessionId,
      };
    } finally {
      sessionStore.setLoggingIn(false);
    }
  },

  change_password: async (db, args) => {
    const { req } = args as { req: { user_id: string; mat_khau_cu: string; mat_khau_moi: string } };
    const policyError = validatePasswordPolicy(req.mat_khau_moi);
    if (policyError) {
      throw new Error(policyError);
    }

    let currentAuthUser = auth.currentUser;
    // Nếu auth.currentUser đang null hoặc chưa có email, tự động khôi phục xác thực bằng mat_khau_cu
    if (!currentAuthUser || !currentAuthUser.email) {
      const userObj = db.users.find((u) => u.id === req.user_id) || db.users.find((u) => u.id === auth.currentUser?.uid);
      const username = userObj?.ten_dang_nhap || sessionStore.getCurrentUser()?.ten_dang_nhap;
      if (username) {
        const authEmail = usernameToAuthEmail(username);
        try {
          const cred = await signInWithEmailAndPassword(auth, authEmail, req.mat_khau_cu);
          currentAuthUser = cred.user;
        } catch (signInErr: any) {
          const code = signInErr?.code || '';
          if (code === 'auth/user-not-found' || code === 'auth/invalid-credential') {
            try {
              const createdCred = await createUserWithEmailAndPassword(auth, authEmail, req.mat_khau_cu);
              currentAuthUser = createdCred.user;
            } catch (createErr: any) {
              if (createErr?.code === 'auth/email-already-in-use') {
                throw new Error('Mật khẩu hiện tại không chính xác');
              }
            }
          } else {
            throw new Error('Mật khẩu hiện tại không chính xác');
          }
        }
      }
    }

    if (!currentAuthUser || !currentAuthUser.email) {
      throw new Error('Phiên đăng nhập Firebase Auth không hợp lệ. Vui lòng đăng nhập lại.');
    }

    try {
      const credential = EmailAuthProvider.credential(currentAuthUser.email, req.mat_khau_cu);
      await reauthenticateWithCredential(currentAuthUser, credential);
    } catch {
      throw new Error('Mật khẩu hiện tại không chính xác');
    }

    await updatePassword(currentAuthUser, req.mat_khau_moi);

    const targetUid = currentAuthUser.uid;
    const user = db.users.find((u) => u.id === targetUid || u.id === req.user_id);
    if (user) {
      delete (user as any).mat_khau;
      delete (user as any).mat_khau_hash;
      delete (user as any).activeSessionId;
      delete (user as any).lastLoginDevice;
      delete (user as any).lastActiveAt;
      user.must_change_password = false;
      user.updated_at = new Date().toISOString();
      saveMockDb(db);
      sessionStore.setCurrentUser(user);
      await centralDataService
        .saveDoc('users', user.id, sanitizeUserForCloud(user))
        .catch(() => { });
    }
    return undefined;
  },

  get_current_user: async (db) => {
    return stripSecretsFromUser(db.users[0]);
  },

  get_all_users: async (db) => {
    return db.users.map((u) => stripSecretsFromUser(u));
  },

  create_user: async (db, args) => {
    const { req } = args as {
      req: { ten_dang_nhap: string; ho_ten: string; mat_khau: string; vai_tro: string; chuc_danh?: string };
    };
    const createPolicyErr = validatePasswordPolicy(req.mat_khau);
    if (createPolicyErr) {
      throw new Error(createPolicyErr);
    }
    const normalizedU = req.ten_dang_nhap.trim().toLowerCase();
    const exists = db.users.some((u) => u.ten_dang_nhap.toLowerCase() === normalizedU);
    if (exists) throw new Error('Tên đăng nhập đã tồn tại');

    let newUid = '';
    if (IS_CLOUD_FUNCTIONS_ENABLED) {
      try {
        const createFn = httpsCallable<typeof req, { success: boolean; user: User }>(
          functions,
          'adminCreateUser'
        );
        const res = await createFn({
          ...req,
          ten_dang_nhap: normalizedU,
        });
        const createdUser = stripSecretsFromUser(res.data.user);
        db.users.push(createdUser);
        saveMockDb(db);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('ubkt_users_updated', { detail: createdUser }));
        }
        return createdUser;
      } catch (fnErr: any) {
        console.warn('[Auth] Lỗi Cloud Function adminCreateUser, chuyển sang provisioner cục bộ:', fnErr);
      }
    }

    try {
      const provisionRes = await provisionFirebaseUserForStaff(normalizedU, req.mat_khau);
      newUid = provisionRes.uid;
    } catch (authErr: any) {
      console.error('[Auth] Lỗi khởi tạo Firebase Auth cho user mới:', authErr);
      throw new Error(authErr?.message || 'Không thể tạo tài khoản trên Firebase Authentication');
    }

    if (!newUid) {
      throw new Error('Khởi tạo Firebase UID cho tài khoản thất bại. Vui lòng thử lại.');
    }

    const now = new Date().toISOString();
    const newUser: User = {
      id: newUid,
      firebaseUid: newUid,
      ten_dang_nhap: req.ten_dang_nhap.trim(),
      ho_ten: req.ho_ten.trim(),
      vai_tro: req.vai_tro as User['vai_tro'],
      chuc_danh: req.chuc_danh || 'Chuyên viên UBKT',
      trang_thai: 1,
      must_change_password: true,
      created_at: now,
      updated_at: now,
    };
    db.users.push(newUser);
    saveMockDb(db);
    try {
      await setDoc(doc(firestoreDb, 'users', newUid), sanitizeUserForCloud(newUser));
    } catch (saveErr) {
      console.warn('[Auth] Không thể lưu trực tiếp users/{newUid} lên Firestore:', saveErr);
    }
    await centralDataService.saveDoc('users', newUser.id, sanitizeUserForCloud(newUser)).catch(() => { });
    const cleanUser = stripSecretsFromUser(newUser);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('ubkt_users_updated', { detail: cleanUser }));
    }
    return cleanUser;
  },

  reset_user_password: async (db, args) => {
    const { req } = args as {
      req: {
        user_id: string;
        originalId?: string;
        ten_dang_nhap?: string;
        mat_khau_moi: string;
      };
    };
    const resetPolicyErr = validatePasswordPolicy(req.mat_khau_moi);
    if (resetPolicyErr) {
      throw new Error(resetPolicyErr);
    }
    const resolved = await resolveUserFromDbOrCloud(db, {
      user_id: req.user_id,
      originalId: req.originalId,
      ten_dang_nhap: req.ten_dang_nhap,
    });
    if (!resolved) throw new Error('Người dùng không tồn tại');
    const { user } = resolved;

    const normalizedU = user.ten_dang_nhap.trim().toLowerCase();
    let resolvedUid = '';

    // 1. Thử gọi Cloud Function adminResetPassword nếu đã cấu hình
    let cloudFnSuccess = false;
    if (IS_CLOUD_FUNCTIONS_ENABLED) {
      try {
        const resetPasswordFn = httpsCallable<
          { uid: string; password: string },
          { success: boolean; uid: string; must_change_password: boolean; updated_at: string }
        >(functions, 'adminResetPassword');

        const result = await resetPasswordFn({
          uid: resolvedUid || user.id,
          password: req.mat_khau_moi,
        });

        if (result.data?.success) {
          cloudFnSuccess = true;
          if (result.data.uid) resolvedUid = result.data.uid;
        }
      } catch (fnErr: any) {
        console.warn('[Auth] Không thể gọi Cloud Function adminResetPassword:', fnErr);
      }
    }

    // 2. Dự phòng: Dùng provisionFirebaseUserForStaff để tạo hoặc liên kết tài khoản Firebase Auth
    if (!cloudFnSuccess) {
      try {
        const provisionRes = await provisionFirebaseUserForStaff(normalizedU, req.mat_khau_moi);
        resolvedUid = provisionRes.uid;
      } catch (createErr: any) {
        console.warn('[Auth] Lỗi provisioner khi đặt lại mật khẩu:', createErr);
        if (!resolvedUid || resolvedUid.length < 20) {
          try {
            const usersSnap = await getDocs(collection(firestoreDb, 'users'));
            const matchingDoc = usersSnap.docs.find(
              (d: any) => String(d.data().ten_dang_nhap || '').toLowerCase() === normalizedU
            );
            if (matchingDoc && matchingDoc.id.length >= 20) {
              resolvedUid = matchingDoc.id;
            }
          } catch { }
        }
      }
    }

    if (!resolvedUid) {
      resolvedUid = user.id;
    }

    const now = new Date().toISOString();
    const oldId = user.id;
    user.id = resolvedUid;
    user.firebaseUid = resolvedUid;
    user.must_change_password = true;
    delete user.mat_khau;
    delete user.mat_khau_hash;
    user.updated_at = now;
    saveMockDb(db);

    // Cập nhật lên Firestore users/{resolvedUid}
    try {
      await setDoc(
        doc(firestoreDb, 'users', resolvedUid),
        {
          id: resolvedUid,
          firebaseUid: resolvedUid,
          ten_dang_nhap: user.ten_dang_nhap,
          ho_ten: user.ho_ten,
          vai_tro: user.vai_tro,
          chuc_danh: user.chuc_danh || 'Chuyên viên UBKT',
          trang_thai: user.trang_thai,
          must_change_password: true,
          updated_at: now,
        },
        { merge: true }
      );
      if (oldId && oldId !== resolvedUid) {
        const oldPcSnap = await getDoc(doc(firestoreDb, 'phan_cong_dia_ban', oldId)).catch(() => null);
        if (oldPcSnap && oldPcSnap.exists()) {
          await setDoc(doc(firestoreDb, 'phan_cong_dia_ban', resolvedUid), {
            ...oldPcSnap.data(),
            id: resolvedUid,
            user_id: resolvedUid,
            updated_at: now,
          }, { merge: true });
          await deleteDoc(doc(firestoreDb, 'phan_cong_dia_ban', oldId)).catch(() => { });
        }
        await deleteDoc(doc(firestoreDb, 'users', oldId)).catch(() => { });
      }
    } catch (saveErr) {
      console.warn('[Auth] Lỗi lưu Firestore khi đặt lại mật khẩu:', saveErr);
    }

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('ubkt_users_updated', { detail: user }));
    }
    return undefined;
  },

  sync_user_uid: async (db, args) => {
    const { user_id, password, ten_dang_nhap } = args as {
      user_id: string;
      password?: string;
      ten_dang_nhap?: string;
    };
    const resolved = await resolveUserFromDbOrCloud(db, { user_id, ten_dang_nhap });
    if (!resolved) throw new Error('Người dùng không tồn tại');
    const { user } = resolved;

    const normalizedU = user.ten_dang_nhap.trim().toLowerCase();
    const tempPassword = password || 'Ubkt@2026!';
    let resolvedUid = '';

    // 1. Thử gọi Cloud Function adminSyncUserUid nếu có
    if (IS_CLOUD_FUNCTIONS_ENABLED) {
      try {
        const syncFn = httpsCallable<any, { success: boolean; uid: string; user: User }>(
          functions,
          'adminSyncUserUid'
        );
        const res = await syncFn({
          ten_dang_nhap: normalizedU,
          ho_ten: user.ho_ten,
          vai_tro: user.vai_tro,
          chuc_danh: user.chuc_danh,
          old_id: user.id,
          password: tempPassword,
        });
        if (res.data?.success && res.data.uid) {
          resolvedUid = res.data.uid;
        }
      } catch (fnErr) {
        console.warn('[Auth] Lỗi Cloud Function adminSyncUserUid:', fnErr);
      }
    }

    // 2. Kiểm tra nếu user đã có firebaseUid hợp lệ từ trước
    if (!resolvedUid && user.firebaseUid && user.firebaseUid.length >= 20) {
      resolvedUid = user.firebaseUid;
    }

    // 3. Dùng provisionFirebaseUserForStaff để tạo hoặc liên kết tài khoản Firebase Auth
    if (!resolvedUid || resolvedUid.length < 20) {
      try {
        const provRes = await provisionFirebaseUserForStaff(normalizedU, tempPassword);
        resolvedUid = provRes.uid;
      } catch (err: any) {
        console.warn('[Auth] Lỗi provisioner khi đồng bộ UID:', err);
        try {
          const usersSnap = await getDocs(collection(firestoreDb, 'users'));
          const matchingDoc = usersSnap.docs.find(
            (d: any) => String(d.data().ten_dang_nhap || '').toLowerCase() === normalizedU
          );
          if (matchingDoc && matchingDoc.id.length >= 20) {
            resolvedUid = matchingDoc.id;
          }
        } catch { }
      }
    }

    if (!resolvedUid) {
      resolvedUid = user.id;
    }

    const now = new Date().toISOString();
    const oldId = user.id;
    user.id = resolvedUid;
    user.firebaseUid = resolvedUid;
    user.updated_at = now;

    // Deduplicate db.users để chỉ giữ lại 1 bản ghi duy nhất cho tên đăng nhập này
    db.users = db.users.filter(
      (u) => u.id === resolvedUid || u.ten_dang_nhap.toLowerCase() !== normalizedU
    );
    const existingIdx = db.users.findIndex((u) => u.id === resolvedUid);
    if (existingIdx !== -1) {
      db.users[existingIdx] = user;
    } else {
      db.users.push(user);
    }
    saveMockDb(db);

    const userPayload: any = {
      ...sanitizeUserForCloud(user),
      id: resolvedUid,
      firebaseUid: resolvedUid,
      updated_at: now,
    };
    try {
      await setDoc(doc(firestoreDb, 'users', resolvedUid), userPayload, { merge: true });
      if (oldId && oldId !== resolvedUid) {
        const oldPcSnap = await getDoc(doc(firestoreDb, 'phan_cong_dia_ban', oldId)).catch(() => null);
        if (oldPcSnap && oldPcSnap.exists()) {
          await setDoc(doc(firestoreDb, 'phan_cong_dia_ban', resolvedUid), {
            ...oldPcSnap.data(),
            id: resolvedUid,
            user_id: resolvedUid,
            updated_at: now,
          }, { merge: true });
          await deleteDoc(doc(firestoreDb, 'phan_cong_dia_ban', oldId)).catch(() => { });
        }
        await deleteDoc(doc(firestoreDb, 'users', oldId)).catch(() => { });
      }
    } catch (saveErr) {
      console.warn('[Auth] Lỗi lưu Firestore khi đồng bộ UID:', saveErr);
    }

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('ubkt_users_updated', { detail: user }));
    }
    return user;
  },

  sync_all_users_uid: async (db, _args) => {
    const users = [...db.users];
    let synced = 0;
    for (const u of users) {
      try {
        await mockInvoke<User>('sync_user_uid', { user_id: u.id, ten_dang_nhap: u.ten_dang_nhap });
        synced++;
      } catch (e) {
        console.warn(`[Auth] Không thể đồng bộ UID cho @${u.ten_dang_nhap}:`, e);
      }
    }
    return { success: true, count: synced, total: users.length };
  },

  update_user: async (db, args) => {
    const { req } = args as {
      req: {
        user_id: string;
        originalId?: string;
        ten_dang_nhap?: string;
        ho_ten: string;
        vai_tro: string;
        trang_thai: number;
        chuc_danh?: string;
        firebaseUid?: string;
      };
    };

    const targetFirebaseUid = (req.firebaseUid || '').trim();

    const resolved = await resolveUserFromDbOrCloud(db, {
      user_id: req.user_id,
      originalId: req.originalId,
      ten_dang_nhap: req.ten_dang_nhap,
      firebaseUid: req.firebaseUid,
      ho_ten: req.ho_ten,
    });

    let user: User & { mat_khau?: string; mat_khau_hash?: string };

    if (resolved) {
      user = resolved.user;
    } else {
      console.warn(`[Auth] Không tìm thấy user với id=${req.user_id}, khôi phục tạo mới từ dữ liệu cập nhật`);
      const now = new Date().toISOString();
      const resolvedId = req.firebaseUid?.trim() || req.originalId?.trim() || req.user_id?.trim() || `user_${Date.now()}`;
      user = {
        id: resolvedId,
        firebaseUid: req.firebaseUid?.trim() || undefined,
        ten_dang_nhap: req.ten_dang_nhap?.trim() || resolvedId,
        ho_ten: req.ho_ten.trim(),
        vai_tro: req.vai_tro as User['vai_tro'],
        chuc_danh: req.chuc_danh || 'Chuyên viên UBKT',
        trang_thai: req.trang_thai,
        must_change_password: false,
        created_at: now,
        updated_at: now,
      };
      db.users.push(user);
    }

    const oldId = user.id;
    const now = new Date().toISOString();

    user.ho_ten = req.ho_ten;
    user.vai_tro = req.vai_tro as User['vai_tro'];
    user.trang_thai = req.trang_thai;
    if (req.chuc_danh !== undefined) {
      user.chuc_danh = req.chuc_danh;
    }
    delete user.mat_khau;
    delete (user as any).mat_khau_hash;
    delete (user as any).activeSessionId;
    delete (user as any).lastLoginDevice;
    delete (user as any).lastActiveAt;
    user.updated_at = now;

    // Xác định Firebase UID mới được gắn vào hoặc tự động provision nếu thiếu
    let newFirebaseUid = targetFirebaseUid && targetFirebaseUid.length >= 20
      ? targetFirebaseUid
      : (user.firebaseUid && user.firebaseUid.length >= 20 ? user.firebaseUid : '');

    if (!newFirebaseUid || newFirebaseUid.length < 20) {
      try {
        const provRes = await provisionFirebaseUserForStaff(user.ten_dang_nhap, 'Ubkt@2026!');
        if (provRes?.uid) newFirebaseUid = provRes.uid;
      } catch (provErr) {
        console.warn('[Auth] Không thể auto-provision UID khi update:', provErr);
      }
    }

    const isUidChanged = Boolean(newFirebaseUid && newFirebaseUid.length >= 20 && oldId !== newFirebaseUid);

    if (newFirebaseUid && newFirebaseUid.length >= 20) {
      user.firebaseUid = newFirebaseUid;
      user.id = newFirebaseUid;
    }

    const updatedUserData = sanitizeUserForCloud(user);

    // 1) Sử dụng setDoc(doc(firestoreDb, 'users', newFirebaseUid), updatedUserData, { merge: true })
    // Tuyệt đối không dùng updateDoc để tránh lỗi not-found khi document mang UID mới chưa tồn tại.
    try {
      await setDoc(doc(firestoreDb, 'users', user.id), updatedUserData, { merge: true });
    } catch (saveErr) {
      console.warn(`[Auth] Không thể setDoc users/${user.id}:`, saveErr);
    }

    // 2) Xóa document mang id cũ trên Firestore (nếu oldId !== newFirebaseUid) và di chuyển phân công địa bàn
    if (isUidChanged && oldId) {
      try {
        const oldPcSnap = await getDoc(doc(firestoreDb, 'phan_cong_dia_ban', oldId)).catch(() => null);
        if (oldPcSnap && oldPcSnap.exists()) {
          await setDoc(doc(firestoreDb, 'phan_cong_dia_ban', user.id), {
            ...oldPcSnap.data(),
            id: user.id,
            user_id: user.id,
            updated_at: now,
          }, { merge: true });
          await deleteDoc(doc(firestoreDb, 'phan_cong_dia_ban', oldId)).catch(() => { });
        }
        await deleteDoc(doc(firestoreDb, 'users', oldId)).catch(() => { });
      } catch (migErr) {
        console.warn('[Auth] Lỗi di trú document cũ sang UID mới trên Firestore:', migErr);
      }
    }

    // 3) Cập nhật lại id của user trong bộ nhớ cục bộ (indexedDbStorage, sessionStore, localStorage, centralDataService)
    db.users = db.users.filter(
      (u) => u.id === user.id || u.ten_dang_nhap.toLowerCase() !== user.ten_dang_nhap.toLowerCase()
    );
    const updatedIdx = db.users.findIndex((u) => u.id === user.id);
    if (updatedIdx !== -1) {
      db.users[updatedIdx] = user;
    } else {
      db.users.push(user);
    }
    saveMockDb(db);
    indexedDbStorage.setItem('ubkt_mock_db', db).catch(() => { });

    // Đồng bộ sessionStore nếu user đang đăng nhập chính là user vừa được cập nhật
    const currentSessionUser = sessionStore.getCurrentUser();
    if (
      currentSessionUser &&
      (currentSessionUser.id === oldId ||
        currentSessionUser.id === user.id ||
        (currentSessionUser.ten_dang_nhap &&
          currentSessionUser.ten_dang_nhap.toLowerCase() === user.ten_dang_nhap.toLowerCase()))
    ) {
      sessionStore.setCurrentUser({
        ...currentSessionUser,
        ...stripSecretsFromUser(user),
        id: user.id,
        firebaseUid: user.firebaseUid,
      });
    }

    await centralDataService.saveDoc('users', user.id, updatedUserData).catch(() => { });

    // Nếu tài khoản bị khóa (trang_thai === 0), đồng bộ hồ sơ địa bàn đưa các đơn vị về "Chưa phân công"
    if (req.trang_thai === 0) {
      const rawPc = typeof localStorage !== 'undefined' ? localStorage.getItem('ubkt_phan_cong_dia_ban') : null;
      const pcList: PhanCongDiaBan[] = rawPc ? JSON.parse(rawPc) : (db.phanCongDiaBan || []);
      const rawRecords = typeof localStorage !== 'undefined' ? localStorage.getItem('ubkt_ho_so_dia_ban_records') : null;
      const records: DiaBanRecord[] = rawRecords
        ? JSON.parse(rawRecords)
        : centralDataService.getHoSoDiaBanRecords();
      const updatedRecords = deriveAllOfficerFields(records, pcList, db.users, {
        usersComplete: true,
      });
      if (updatedRecords !== records) {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem('ubkt_ho_so_dia_ban_records', JSON.stringify(updatedRecords));
        }
        for (const r of updatedRecords) {
          const oldR = records.find((x) => x.id === r.id);
          if (oldR !== r) {
            await centralDataService.saveBackgroundDiaBanRecord(r.id, r, [
              'can_bo_phu_trach_id',
              'can_bo_phu_trach_ids',
              'can_bo_phu_trach_ten',
              'can_bo_chuc_vu',
              'thoi_gian_phan_cong',
              'lich_su_phu_trach',
            ]);
          }
        }
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('ubkt_diaban_records_updated', { detail: updatedRecords }));
          window.dispatchEvent(new CustomEvent('ubkt_assignments_updated', { detail: pcList }));
        }
      }
    }

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('ubkt_users_updated'));
    }
    return undefined;
  },

  delete_user: async (db, args) => {
    const { user_id, actor_id, actor_name, ten_dang_nhap } = args as {
      user_id: string;
      actor_id?: string;
      actor_name?: string;
      ten_dang_nhap?: string;
    };
    const resolved = await resolveUserFromDbOrCloud(db, { user_id, ten_dang_nhap });
    const deletedUser = resolved?.user || db.users.find((u) => u.id === user_id);
    const targetUserId = resolved ? resolved.user.id : user_id;
    db.users = db.users.filter((u) => u.id !== user_id && u.id !== targetUserId);
    saveMockDb(db);
    await centralDataService.deleteDoc('users', targetUserId, actor_name);

    // 1. Xóa bản phân công của người đó (cả localStorage và Firestore)
    const rawPc = typeof localStorage !== 'undefined' ? localStorage.getItem('ubkt_phan_cong_dia_ban') : null;
    let pcList: PhanCongDiaBan[] = rawPc ? JSON.parse(rawPc) : (db.phanCongDiaBan || []);
    const userAssignment = pcList.find((p) => p.user_id === user_id);
    const affectedUnitIds = userAssignment?.don_vi_ids || [];

    pcList = pcList.filter((p) => p.user_id !== user_id);
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('ubkt_phan_cong_dia_ban', JSON.stringify(pcList));
    }
    db.phanCongDiaBan = pcList;
    await centralDataService.deleteDoc('phan_cong_dia_ban', user_id, actor_name);

    // 2. Cập nhật hồ sơ địa bàn bằng deriveAllOfficerFields rồi lưu những hồ sơ thay đổi
    const rawRecords = typeof localStorage !== 'undefined' ? localStorage.getItem('ubkt_ho_so_dia_ban_records') : null;
    let records: DiaBanRecord[] = rawRecords
      ? JSON.parse(rawRecords)
      : centralDataService.getHoSoDiaBanRecords();
    const updatedRecords = deriveAllOfficerFields(records, pcList, db.users, {
      usersComplete: true,
    });
    if (updatedRecords !== records) {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('ubkt_ho_so_dia_ban_records', JSON.stringify(updatedRecords));
      }
      for (const r of updatedRecords) {
        const oldR = records.find((x) => x.id === r.id);
        if (oldR !== r) {
          await centralDataService.saveBackgroundDiaBanRecord(r.id, r, [
            'can_bo_phu_trach_id',
            'can_bo_phu_trach_ids',
            'can_bo_phu_trach_ten',
            'can_bo_chuc_vu',
            'thoi_gian_phan_cong',
            'lich_su_phu_trach',
          ]);
        }
      }
    }

    // 3. Ghi audit log
    const affectedUnitNames = affectedUnitIds
      .map((id) => (db.donViList || []).find((d) => d.id === id)?.ten || id)
      .join(', ');
    const logItem: NhatKy = {
      id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      nguoi_dung_id: actor_id || null,
      ten_nguoi_dung: actor_name || 'Quản trị viên',
      hanh_dong: `Xóa tài khoản cán bộ "${deletedUser?.ho_ten || user_id}" (@${deletedUser?.ten_dang_nhap || ''}). ${affectedUnitIds.length > 0
        ? `Đã xóa phân công và chuyển ${affectedUnitIds.length} đơn vị về Chưa phân công: ${affectedUnitNames}`
        : 'Cán bộ không có đơn vị phân công'
        }`,
      bang_anh_huong: 'users',
      ban_ghi_id: user_id,
      du_lieu_cu: deletedUser ? JSON.stringify(deletedUser) : null,
      du_lieu_moi: null,
      thoi_gian: new Date().toISOString(),
    };
    db.auditLogs = db.auditLogs || [];
    db.auditLogs.unshift(logItem);
    saveMockDb(db);
    centralDataService.saveDoc('audit_logs', logItem.id, logItem).catch(() => { });

    // 4. Bắn các sự kiện đồng bộ
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('ubkt_assignments_updated', { detail: pcList }));
      window.dispatchEvent(new CustomEvent('ubkt_diaban_records_updated', { detail: updatedRecords }));
      window.dispatchEvent(new CustomEvent('ubkt_users_updated'));
    }
    return undefined;
  },
});

export const authApi = {
  login: (req: { ten_dang_nhap: string; mat_khau: string; ghi_nho?: boolean }) =>
    mockInvoke<{ user: User; token: string; sessionId?: string }>('login', { req }),

  logout: async () => {
    await signOut(auth).catch(() => { });
  },

  changePassword: (req: { user_id: string; mat_khau_cu: string; mat_khau_moi: string }) =>
    mockInvoke<void>('change_password', { req }),

  getCurrentUser: (user_id: string) =>
    requestApi<User>(`/api/current-user/${user_id}`, 'GET', undefined, 'get_current_user', {
      user_id,
    }),

  getAllUsers: () => mockInvoke<User[]>('get_all_users'),

  createUser: (
    req: { ten_dang_nhap: string; ho_ten: string; mat_khau: string; vai_tro: string; chuc_danh?: string },
    actor_id: string,
    actor_name: string
  ) => mockInvoke<User>('create_user', { req, actor_id, actor_name }),

  resetUserPassword: (
    req: {
      user_id: string;
      originalId?: string;
      ten_dang_nhap?: string;
      mat_khau_moi: string;
    },
    actor_id: string,
    actor_name: string
  ) => mockInvoke<void>('reset_user_password', { req, actor_id, actor_name }),

  updateUser: (
    req: {
      user_id: string;
      originalId?: string;
      ten_dang_nhap?: string;
      ho_ten: string;
      vai_tro: string;
      trang_thai: number;
      chuc_danh?: string;
      firebaseUid?: string;
    },
    actor_id: string,
    actor_name: string
  ) => mockInvoke<void>('update_user', { req, actor_id, actor_name }),

  deleteUser: (user_id: string, actor_id: string, actor_name: string, ten_dang_nhap?: string) =>
    mockInvoke<void>('delete_user', { user_id, actor_id, actor_name, ten_dang_nhap }),

  syncUserUid: (user_id: string, password?: string, ten_dang_nhap?: string) =>
    mockInvoke<User>('sync_user_uid', { user_id, password, ten_dang_nhap }),

  syncAllUsersUid: () =>
    mockInvoke<{ success: boolean; count: number; total: number }>('sync_all_users_uid'),
};

