/**
 * Bộ kiểm thử tự động cho Firestore Security Rules (firestore.rules)
 * sử dụng @firebase/rules-unit-testing trên Firebase Firestore Emulator.
 *
 * Cách chạy:
 *   npm run test:rules
 *   (hoặc: npx firebase emulators:exec --only firestore "node --test tests/firestore.rules.test.mjs")
 */

import { describe, it, before, after, beforeEach } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails,
} from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, deleteDoc, collection, getDocs } from 'firebase/firestore';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const RULES_PATH = path.resolve(__dirname, '../firestore.rules');

const PROJECT_ID = 'ubkt-rules-test';
const ADMIN_UID = 'uid-admin-001';
const BIEN_TAP_UID = 'uid-bientap-001';
const ASSIGNED_UNIT_ID = 'dv-duoc-phan-cong';
const UNASSIGNED_UNIT_ID = 'dv-khong-duoc-phan-cong';

let testEnv;

describe('Firestore Security Rules (firestore.rules)', () => {
  before(async () => {
    const rules = fs.readFileSync(RULES_PATH, 'utf8');
    testEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: {
        rules,
        host: '127.0.0.1',
        port: 8080,
      },
    });
  });

  after(async () => {
    if (testEnv) {
      await testEnv.cleanup();
    }
  });

  beforeEach(async () => {
    await testEnv.clearFirestore();

    // Khởi tạo dữ liệu nền (bỏ qua Rules bằng withSecurityRulesDisabled)
    await testEnv.withSecurityRulesDisabled(async (context) => {
      const adminDb = context.firestore();

      // 1. Hồ sơ ADMIN
      await setDoc(doc(adminDb, 'users', ADMIN_UID), {
        id: ADMIN_UID,
        ten_dang_nhap: 'admin',
        ho_ten: 'Quản trị viên Hệ thống',
        vai_tro: 'ADMIN',
        trang_thai: 1,
        must_change_password: false,
      });

      // 2. Hồ sơ BIEN_TAP
      await setDoc(doc(adminDb, 'users', BIEN_TAP_UID), {
        id: BIEN_TAP_UID,
        ten_dang_nhap: 'bientap1',
        ho_ten: 'Cán bộ Biên tập 1',
        vai_tro: 'BIEN_TAP',
        trang_thai: 1,
        must_change_password: false,
      });

      // 3. Phân công BIEN_TAP phụ trách duy nhất đơn vị ASSIGNED_UNIT_ID
      await setDoc(doc(adminDb, 'phan_cong_dia_ban', BIEN_TAP_UID), {
        id: BIEN_TAP_UID,
        user_id: BIEN_TAP_UID,
        user_name: 'Cán bộ Biên tập 1',
        don_vi_ids: [ASSIGNED_UNIT_ID],
      });

      // 4. Hai đơn vị mẫu
      await setDoc(doc(adminDb, 'don_vi', ASSIGNED_UNIT_ID), {
        id: ASSIGNED_UNIT_ID,
        ten: 'Chi bộ Được Phân Công',
        loai: 'CHI_BO',
      });
      await setDoc(doc(adminDb, 'don_vi', UNASSIGNED_UNIT_ID), {
        id: UNASSIGNED_UNIT_ID,
        ten: 'Chi bộ Không Được Phân Công',
        loai: 'CHI_BO',
      });
    });
  });

  // ── TRƯỜNG HỢP 1: CHƯA ĐĂNG NHẬP (UNAUTHENTICATED) ─────────────────────────
  it('1. Người dùng chưa đăng nhập bị từ chối đọc và ghi mọi collection', async () => {
    const unauthDb = testEnv.unauthenticatedContext().firestore();

    await assertFails(getDoc(doc(unauthDb, 'users', ADMIN_UID)));
    await assertFails(getDocs(collection(unauthDb, 'don_vi')));
    await assertFails(getDocs(collection(unauthDb, 'chuong_trinh')));

    await assertFails(
      setDoc(doc(unauthDb, 'chuong_trinh', 'ct-unauth'), {
        id: 'ct-unauth',
        chu_the: 'UBKT Đảng ủy',
        noi_dung: 'Nội dung kiểm tra',
        nam: 2026,
        trang_thai: 'DANG_THUC_HIEN',
        don_vi_id: ASSIGNED_UNIT_ID,
      })
    );
  });

  // ── TRƯỜNG HỢP 2: BIEN_TAP GHI VÀO ĐƠN VỊ KHÔNG ĐƯỢC PHÂN CÔNG vs ĐƯỢC PHÂN CÔNG
  it('2. BIEN_TAP bị từ chối ghi vào đơn vị không được phân công, nhưng ghi được vào đơn vị được phân công', async () => {
    const bienTapDb = testEnv.authenticatedContext(BIEN_TAP_UID).firestore();

    // 2.1. Ghi vào đơn vị KHÔNG được phân công -> BỊ TỪ CHỐI
    await assertFails(
      setDoc(doc(bienTapDb, 'chuong_trinh', 'ct-trai-phep'), {
        id: 'ct-trai-phep',
        chu_the: 'Chi bộ Không Được Phân Công',
        noi_dung: 'Kiểm tra đảng viên chấp hành',
        nam: 2026,
        trang_thai: 'CHUA_THUC_HIEN',
        don_vi_id: UNASSIGNED_UNIT_ID,
      })
    );

    await assertFails(
      setDoc(doc(bienTapDb, 'ho_so_dia_ban_records', UNASSIGNED_UNIT_ID), {
        id: UNASSIGNED_UNIT_ID,
        ten_dia_ban: 'Chi bộ Không Được Phân Công',
      })
    );

    // 2.2. Ghi vào đơn vị ĐƯỢC phân công -> THÀNH CÔNG
    await assertSucceeds(
      setDoc(doc(bienTapDb, 'chuong_trinh', 'ct-hop-le'), {
        id: 'ct-hop-le',
        chu_the: 'Chi bộ Được Phân Công',
        noi_dung: 'Giám sát chuyên đề năm 2026',
        nam: 2026,
        trang_thai: 'DANG_THUC_HIEN',
        don_vi_id: ASSIGNED_UNIT_ID,
      })
    );

    await assertSucceeds(
      setDoc(doc(bienTapDb, 'ho_so_dia_ban_records', ASSIGNED_UNIT_ID), {
        id: ASSIGNED_UNIT_ID,
        ten_dia_ban: 'Chi bộ Được Phân Công',
      })
    );

    // 2.3. BIEN_TAP bị từ chối ghi vào don_vi, phan_cong_dia_ban, không được xóa users khác nhưng ĐƯỢC đọc users để hiển thị & đồng bộ
    await assertFails(
      setDoc(doc(bienTapDb, 'don_vi', 'dv-moi'), {
        id: 'dv-moi',
        ten: 'Chi bộ Mới',
        loai: 'CHI_BO',
      })
    );
    await assertSucceeds(getDoc(doc(bienTapDb, 'users', ADMIN_UID)));
    await assertSucceeds(getDoc(doc(bienTapDb, 'users', BIEN_TAP_UID)));
    await assertSucceeds(getDocs(collection(bienTapDb, 'users')));
    await assertFails(deleteDoc(doc(bienTapDb, 'users', ADMIN_UID)));
  });

  // ── TRƯỜNG HỢP 3: ADMIN GHI BÌNH THƯỜNG & CHẶN LƯU MẬT KHẨU TRONG FIRESTORE ──
  it('3. ADMIN ghi bình thường trên mọi đơn vị/collection nhưng bị chặn nếu lưu trường mật khẩu vào users', async () => {
    const adminDb = testEnv.authenticatedContext(ADMIN_UID).firestore();

    // 3.1. ADMIN tạo đơn vị mới, chương trình mới ở bất kỳ đơn vị nào -> THÀNH CÔNG
    await assertSucceeds(
      setDoc(doc(adminDb, 'don_vi', 'dv-admin-created'), {
        id: 'dv-admin-created',
        ten: 'Chi bộ Trực thuộc Mới',
        loai: 'CHI_BO',
      })
    );

    await assertSucceeds(
      setDoc(doc(adminDb, 'chuong_trinh', 'ct-admin-1'), {
        id: 'ct-admin-1',
        chu_the: 'Ủy ban Kiểm tra Đảng ủy',
        noi_dung: 'Kiểm tra tài chính đảng',
        nam: 2026,
        trang_thai: 'DA_HOAN_THANH',
        don_vi_id: UNASSIGNED_UNIT_ID,
      })
    );

    // 3.2. ADMIN tạo user hợp lệ (KHÔNG có trường mật khẩu) -> THÀNH CÔNG
    await assertSucceeds(
      setDoc(doc(adminDb, 'users', 'uid-new-user'), {
        id: 'uid-new-user',
        ten_dang_nhap: 'canbomoi',
        ho_ten: 'Đ/c Cán Bộ Mới',
        vai_tro: 'BIEN_TAP',
        trang_thai: 1,
        must_change_password: true,
      })
    );

    // 3.3. ADMIN cố tình ghi trường mat_khau hoặc mat_khau_hash vào users -> BỊ TỪ CHỐI
    await assertFails(
      setDoc(doc(adminDb, 'users', 'uid-bad-user'), {
        id: 'uid-bad-user',
        ten_dang_nhap: 'baduser',
        ho_ten: 'User Lộ Mật Khẩu',
        vai_tro: 'XEM',
        trang_thai: 1,
        mat_khau: 'PlaintextSecret123',
      })
    );

    await assertFails(
      setDoc(doc(adminDb, 'users', 'uid-bad-hash'), {
        id: 'uid-bad-hash',
        ten_dang_nhap: 'badhash',
        ho_ten: 'User Lưu Hash',
        vai_tro: 'XEM',
        trang_thai: 1,
        mat_khau_hash: '$2b$10$abcdefghijklmnopqrstuv',
      })
    );

    // 3.4. Xóa tài khoản khác thành công, nhưng không được tự xóa chính mình
    await assertSucceeds(deleteDoc(doc(adminDb, 'users', 'uid-new-user')));
    await assertFails(deleteDoc(doc(adminDb, 'users', ADMIN_UID)));
  });

  // ── TRƯỜNG HỢP 4: KIỂM TRA XUNG ĐỘT GHI (VERSION TĂNG ĐÚNG 1 ĐƠN VỊ) ────────
  it('4. Bắt buộc version = 1 khi tạo mới và tăng đúng 1 đơn vị khi cập nhật (chuong_trinh, ho_so_dia_ban_records, don_vi, bao_cao_thang)', async () => {
    const adminDb = testEnv.authenticatedContext(ADMIN_UID).firestore();
    const bienTapDb = testEnv.authenticatedContext(BIEN_TAP_UID).firestore();

    // 4.1. Tạo mới chuong_trinh với version = 2 -> BỊ TỪ CHỐI; với version = 1 -> THÀNH CÔNG
    await assertFails(
      setDoc(doc(bienTapDb, 'chuong_trinh', 'ct-ver-test'), {
        id: 'ct-ver-test',
        chu_the: 'Chi bộ Được Phân Công',
        noi_dung: 'Kiểm tra phiên bản khởi tạo sai',
        nam: 2026,
        trang_thai: 'DANG_THUC_HIEN',
        don_vi_id: ASSIGNED_UNIT_ID,
        version: 2,
        updated_by: 'Cán bộ Biên tập 1',
      })
    );

    await assertSucceeds(
      setDoc(doc(bienTapDb, 'chuong_trinh', 'ct-ver-test'), {
        id: 'ct-ver-test',
        chu_the: 'Chi bộ Được Phân Công',
        noi_dung: 'Kiểm tra phiên bản v1',
        nam: 2026,
        trang_thai: 'DANG_THUC_HIEN',
        don_vi_id: ASSIGNED_UNIT_ID,
        version: 1,
        updated_by: 'Cán bộ Biên tập 1',
      })
    );

    // 4.2. Cập nhật chuong_trinh nhưng giữ nguyên version = 1 (xung đột phiên bản cũ) hoặc nhảy cóc version = 3 -> BỊ TỪ CHỐI
    await assertFails(
      setDoc(doc(bienTapDb, 'chuong_trinh', 'ct-ver-test'), {
        id: 'ct-ver-test',
        chu_the: 'Chi bộ Được Phân Công',
        noi_dung: 'Sửa nhưng không tăng version',
        nam: 2026,
        trang_thai: 'DANG_THUC_HIEN',
        don_vi_id: ASSIGNED_UNIT_ID,
        version: 1,
        updated_by: 'Cán bộ Biên tập 1',
      })
    );

    await assertFails(
      setDoc(doc(bienTapDb, 'chuong_trinh', 'ct-ver-test'), {
        id: 'ct-ver-test',
        chu_the: 'Chi bộ Được Phân Công',
        noi_dung: 'Sửa nhảy cóc version = 3',
        nam: 2026,
        trang_thai: 'DANG_THUC_HIEN',
        don_vi_id: ASSIGNED_UNIT_ID,
        version: 3,
        updated_by: 'Cán bộ Biên tập 1',
      })
    );

    // 4.3. Cập nhật chuong_trinh với version tăng đúng 1 (1 -> 2) -> THÀNH CÔNG
    await assertSucceeds(
      setDoc(doc(bienTapDb, 'chuong_trinh', 'ct-ver-test'), {
        id: 'ct-ver-test',
        chu_the: 'Chi bộ Được Phân Công',
        noi_dung: 'Sửa hợp lệ lên v2',
        nam: 2026,
        trang_thai: 'DA_HOAN_THANH',
        don_vi_id: ASSIGNED_UNIT_ID,
        version: 2,
        updated_by: 'Cán bộ Biên tập 1',
      })
    );

    // 4.4. Kiểm tra tương tự cho don_vi, ho_so_dia_ban_records, bao_cao_thang
    await assertSucceeds(
      setDoc(doc(adminDb, 'don_vi', 'dv-ver-1'), {
        id: 'dv-ver-1',
        ten: 'Đơn vị v1',
        loai: 'CHI_BO',
        version: 1,
        updated_by: 'Admin',
      })
    );
    await assertFails(
      setDoc(doc(adminDb, 'don_vi', 'dv-ver-1'), {
        id: 'dv-ver-1',
        ten: 'Đơn vị sửa sai version',
        loai: 'CHI_BO',
        version: 1,
        updated_by: 'Admin',
      })
    );
    await assertSucceeds(
      setDoc(doc(adminDb, 'don_vi', 'dv-ver-1'), {
        id: 'dv-ver-1',
        ten: 'Đơn vị v2',
        loai: 'CHI_BO',
        version: 2,
        updated_by: 'Admin',
      })
    );

    await assertSucceeds(
      setDoc(doc(bienTapDb, 'bao_cao_thang', 'bc-ver-1'), {
        id: 'bc-ver-1',
        tieu_de: 'Báo cáo tháng 10/2026',
        thang: 10,
        nam: 2026,
        don_vi_id: ASSIGNED_UNIT_ID,
        version: 1,
        updated_by: 'Cán bộ Biên tập 1',
      })
    );
    await assertFails(
      setDoc(doc(bienTapDb, 'bao_cao_thang', 'bc-ver-1'), {
        id: 'bc-ver-1',
        tieu_de: 'Báo cáo tháng 10/2026 sửa trùng version',
        thang: 10,
        nam: 2026,
        don_vi_id: ASSIGNED_UNIT_ID,
        version: 1,
        updated_by: 'Cán bộ Biên tập 1',
      })
    );
    await assertSucceeds(
      setDoc(doc(bienTapDb, 'bao_cao_thang', 'bc-ver-1'), {
        id: 'bc-ver-1',
        tieu_de: 'Báo cáo tháng 10/2026 v2',
        thang: 10,
        nam: 2026,
        don_vi_id: ASSIGNED_UNIT_ID,
        version: 2,
        updated_by: 'Cán bộ Biên tập 1',
      })
    );
  });

  // ── TRƯỜNG HỢP 9: PHÂN QUYỀN SYSTEM_CONFIG (SCAN HỒ SƠ) ───────────────────
  it('9. system_config: Chỉ ADMIN được ghi; mọi người dùng đã đăng nhập hợp lệ được đọc', async () => {
    const adminDb = testEnv.authenticatedContext(ADMIN_UID).firestore();
    const bienTapDb = testEnv.authenticatedContext(BIEN_TAP_UID).firestore();
    const unauthDb = testEnv.unauthenticatedContext().firestore();

    const scanConfigRef = doc(adminDb, 'system_config', 'scan_2026');
    const bienTapScanRef = doc(bienTapDb, 'system_config', 'scan_2026');
    const unauthScanRef = doc(unauthDb, 'system_config', 'scan_2026');

    // 1. ADMIN ghi dữ liệu scan thành công
    await assertSucceeds(
      setDoc(scanConfigRef, {
        id: 'scan_2026',
        nam: 2026,
        scanned: {
          'ct-001': {
            ngay: new Date().toISOString(),
            nguoi: 'Quản trị viên',
          },
        },
      })
    );

    // 2. BIEN_TAP được quyền đọc tài liệu system_config/scan_2026
    await assertSucceeds(getDoc(bienTapScanRef));

    // 3. BIEN_TAP không được quyền ghi hoặc sửa đổi system_config
    await assertFails(
      setDoc(
        bienTapScanRef,
        {
          id: 'scan_2026',
          nam: 2026,
          'scanned.ct-002': {
            ngay: new Date().toISOString(),
            nguoi: 'Cán bộ Biên tập',
          },
        },
        { merge: true }
      )
    );

    // 4. Chưa đăng nhập không được đọc hoặc ghi system_config
    await assertFails(getDoc(unauthScanRef));
    await assertFails(
      setDoc(unauthScanRef, {
        id: 'scan_2026',
        nam: 2026,
      })
    );
  });

  // ── TRƯỜNG HỢP 10: SINGLE-SESSION GUARD (CHẶN THIẾT BỊ CŨ GHI ĐÈ DỮ LIỆU) ──────
  it('10. Single-Session Guard: Từ chối ghi khi sessionId không khớp activeSessionId; cho phép ghi khi khớp hoặc khi chưa thiết lập session', async () => {
    const bienTapDb = testEnv.authenticatedContext(BIEN_TAP_UID).firestore();

    // 10.1. Cập nhật activeSessionId cho BIEN_TAP = 'session-device-2'
    await testEnv.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(
        doc(db, 'users', BIEN_TAP_UID),
        { activeSessionId: 'session-device-2' },
        { merge: true }
      );
    });

    // 10.2. Thiết bị cũ gửi sessionId = 'session-device-1' cũ -> BỊ TỪ CHỐI (PERMISSION_DENIED)
    await assertFails(
      setDoc(doc(bienTapDb, 'chuong_trinh', 'ct-stale-device'), {
        id: 'ct-stale-device',
        chu_the: 'Chi bộ Được Phân Công',
        noi_dung: 'Bị chặn bởi phiên cũ',
        nam: 2026,
        trang_thai: 'DANG_THUC_HIEN',
        don_vi_id: ASSIGNED_UNIT_ID,
        sessionId: 'session-device-1', // Khác activeSessionId 'session-device-2'
      })
    );

    // 10.3. Thiết bị cũ gửi request KHÔNG có sessionId -> BỊ TỪ CHỐI
    await assertFails(
      setDoc(doc(bienTapDb, 'chuong_trinh', 'ct-stale-device'), {
        id: 'ct-stale-device',
        chu_the: 'Chi bộ Được Phân Công',
        noi_dung: 'Bị chặn vì thiếu sessionId',
        nam: 2026,
        trang_thai: 'DANG_THUC_HIEN',
        don_vi_id: ASSIGNED_UNIT_ID,
      })
    );

    // 10.4. Thiết bị mới gửi sessionId = 'session-device-2' khớp activeSessionId -> THÀNH CÔNG
    await assertSucceeds(
      setDoc(doc(bienTapDb, 'chuong_trinh', 'ct-active-device'), {
        id: 'ct-active-device',
        chu_the: 'Chi bộ Được Phân Công',
        noi_dung: 'Được ghi nhận thành công từ phiên mới',
        nam: 2026,
        trang_thai: 'DANG_THUC_HIEN',
        don_vi_id: ASSIGNED_UNIT_ID,
        sessionId: 'session-device-2',
      })
    );

    // 10.5. Cập nhật hồ sơ người dùng (users/{userId}) cho phép cập nhật activeSessionId khi đăng nhập thiết bị mới
    await assertSucceeds(
      setDoc(
        doc(bienTapDb, 'users', BIEN_TAP_UID),
        {
          id: BIEN_TAP_UID,
          ten_dang_nhap: 'bientap1',
          ho_ten: 'Cán bộ Biên tập 1',
          vai_tro: 'BIEN_TAP',
          trang_thai: 1,
          activeSessionId: 'session-device-3',
          lastLoginDevice: 'Mozilla/5.0 Chrome Mobile',
        },
        { merge: true }
      )
    );
  });

  // ── TRƯỜNG HỢP 11: BIÊN TẬP VIÊN XEM ĐẦY ĐỦ TOÀN CẢNH, CHỈ GHI PHẦN ĐƯỢC PHÂN CÔNG ──
  it('11. BIEN_TAP đọc được toàn bộ chuong_trinh, lich_thang, phan_cong, phan_cong_dia_ban, don_vi; chỉ ghi đơn vị được phân công', async () => {
    // Dữ liệu nền thuộc đơn vị KHÔNG được phân công
    await testEnv.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, 'chuong_trinh', 'ct-don-vi-khac'), {
        id: 'ct-don-vi-khac',
        chu_the: 'Chi bộ Không Được Phân Công',
        noi_dung: 'Chương trình của đơn vị khác',
        nam: 2026,
        trang_thai: 'DANG_THUC_HIEN',
        don_vi_id: UNASSIGNED_UNIT_ID,
        version: 1,
      });
      await setDoc(doc(db, 'lich_thang', 'lt-don-vi-khac'), {
        id: 'lt-don-vi-khac',
        don_vi_id: UNASSIGNED_UNIT_ID,
        noi_dung: 'Lịch của đơn vị khác',
      });
      await setDoc(doc(db, 'phan_cong', 'pc-admin'), { id: 'pc-admin', user_id: ADMIN_UID, don_vi_ids: [UNASSIGNED_UNIT_ID] });
      await setDoc(doc(db, 'phan_cong_dia_ban', ADMIN_UID), {
        id: ADMIN_UID,
        user_id: ADMIN_UID,
        don_vi_ids: [UNASSIGNED_UNIT_ID],
      });
    });

    const bienTapDb = testEnv.authenticatedContext(BIEN_TAP_UID).firestore();

    // 11.1. Đọc đầy đủ toàn cảnh giống Admin
    await assertSucceeds(getDocs(collection(bienTapDb, 'chuong_trinh')));
    await assertSucceeds(getDoc(doc(bienTapDb, 'chuong_trinh', 'ct-don-vi-khac')));
    await assertSucceeds(getDocs(collection(bienTapDb, 'lich_thang')));
    await assertSucceeds(getDocs(collection(bienTapDb, 'phan_cong')));
    await assertSucceeds(getDocs(collection(bienTapDb, 'phan_cong_dia_ban')));
    await assertSucceeds(getDocs(collection(bienTapDb, 'don_vi')));

    // 11.2. Không được sửa bản ghi của đơn vị khác
    await assertFails(
      setDoc(doc(bienTapDb, 'lich_thang', 'lt-don-vi-khac'), {
        id: 'lt-don-vi-khac',
        don_vi_id: UNASSIGNED_UNIT_ID,
        noi_dung: 'Sửa trái phép',
      })
    );

    // 11.3. Được ghi lịch thuộc đơn vị được phân công
    await assertSucceeds(
      setDoc(doc(bienTapDb, 'lich_thang', 'lt-cua-toi'), {
        id: 'lt-cua-toi',
        don_vi_id: ASSIGNED_UNIT_ID,
        noi_dung: 'Lịch đơn vị được phân công',
      })
    );

    // 11.4. Không được ghi bảng phân công, cơ cấu tổ chức; không được đọc kho_pdf
    await assertFails(setDoc(doc(bienTapDb, 'phan_cong', 'pc-hack'), { id: 'pc-hack', user_id: BIEN_TAP_UID, don_vi_ids: [UNASSIGNED_UNIT_ID] }));
    await assertFails(setDoc(doc(bienTapDb, 'don_vi', UNASSIGNED_UNIT_ID), { id: UNASSIGNED_UNIT_ID, ten: 'Sửa trái phép', loai: 'CHI_BO' }));
    await assertFails(getDocs(collection(bienTapDb, 'kho_pdf')));
  });
});

