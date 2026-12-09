<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use Carbon\Carbon;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Auth;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

/**
 * SubjectController
 *
 * Role in Smart Monitoring System:
 * Manages academic subjects, student class enrollments, manual attendance logging/editing,
 * student attendance history, and recurring weekly subject schedules. Accessible to both
 * teachers (scoped to their own assigned subjects) and administrators (unrestricted access).
 */
class SubjectController extends Controller
{
    /**
     * Fetch a subject and verify the caller is allowed to access or modify it.
     *
     * HOW IT WORKS:
     * Looks up the subject by ID (404 if missing). If the authenticated user is a teacher,
     * verifies `subjects.teacher_user_id` matches their user ID (403 otherwise). Admins
     * automatically pass ownership checks.
     */
    private function assertSubjectAccess(int $subjectId, object $auth)
    {
        $subject = DB::table('subjects')->where('id', $subjectId)->first();
        if (!$subject) {
            abort(response()->json(['ok' => false, 'message' => 'Subject not found'], 404));
        }
        if (($auth->role ?? null) === 'teacher' && (int) $subject->teacher_user_id !== (int) $auth->id) {
            abort(response()->json(['ok' => false, 'message' => 'Unauthorized'], 403));
        }
        return $subject;
    }

    /**
     * Retrieve all active weekly schedule slots for a subject.
     *
     * HOW IT WORKS:
     * Checks whether the `subject_schedules` table exists (returning an empty collection
     * if migrations haven't created it yet), then queries active rows ordered by
     * `day_of_week` (0=Sun..6=Sat) and `start_time`.
     */
    private function getSubjectSchedules(int $subjectId)
    {
        if (! Schema::hasTable('subject_schedules')) {
            return collect();
        }

        return DB::table('subject_schedules')
            ->where('subject_id', $subjectId)
            ->where('is_active', 1)
            ->orderBy('day_of_week')
            ->orderBy('start_time')
            ->get();
    }

    /**
     * Role guard ensuring the authenticated user is either a teacher or an admin.
     * Aborts immediately with HTTP 403 JSON if not authorized.
     */
    protected function ensureTeacherOrAdmin()
    {
        $authUser = Auth::user();
        $role = $authUser->role ?? 'student';
        if (!$authUser || !in_array($role, ['teacher', 'admin'])) {
            abort(response()->json(['ok' => false, 'message' => 'Unauthorized'], 403));
        }
        return $authUser;
    }

    /**
     * List subjects visible to the authenticated teacher or administrator.
     *
     * HOW IT WORKS:
     * Joins `subjects` with `users` to include `teacher_name`. Teachers only receive subjects
     * assigned to their own user ID; admins receive all subjects. Supports optional filtering
     * by `?course=BSIT|BSCS|BSEMC`, ordered newest first.
     */
    public function index(Request $request)
    {
        $auth = $this->ensureTeacherOrAdmin();
        $course = strtoupper((string) $request->query('course', ''));
        $query = DB::table('subjects')
            ->leftJoin('users', 'subjects.teacher_user_id', '=', 'users.id')
            ->select(
                'subjects.id',
                'subjects.code',
                'subjects.name',
                'subjects.course',
                'subjects.section',
                'subjects.teacher_user_id',
                'users.full_name as teacher_name',
                'subjects.created_at'
            );

        // If user is a teacher (not admin), only show subjects assigned to them
        if ($auth->role === 'teacher') {
            $query->where('subjects.teacher_user_id', $auth->id);
        }

        if (in_array($course, ['BSIT', 'BSCS', 'BSEMC'])) {
            $query->where('subjects.course', $course);
        }
        $subjects = $query->orderBy('subjects.created_at', 'desc')->get();
        return response()->json(['ok' => true, 'data' => $subjects]);
    }

    /**
     * Create a new subject/class section.
     *
     * HOW IT WORKS:
     * 1. Validates code, name, course (BSIT/BSCS/BSEMC), section, and optional teacher_user_id.
     * 2. Attempts to drop any legacy `subjects_ai_auto_enroll` DB trigger so students are
     *    enrolled explicitly rather than implicitly.
     * 3. Assigns `teacher_user_id` from the request when an admin selects a verified teacher;
     *    otherwise assigns the authenticated user.
     * 4. Rejects exact duplicates (same code + name + course + section), inserts the row,
     *    and returns HTTP 201 with the joined `teacher_name`.
     */
    public function store(Request $request)
    {
        $auth = $this->ensureTeacherOrAdmin();
        $data = $request->validate([
            'code' => ['required', 'string', 'max:32'],
            'name' => ['required', 'string', 'max:191'],
            'course' => ['required', 'in:BSIT,BSCS,BSEMC'],
            'section' => ['required', 'string', 'max:50'],
            'teacher_user_id' => ['nullable', 'integer', 'exists:users,id'],
        ]);

        // Ensure auto-enrollment trigger is removed (safety check)
        try {
            DB::statement('DROP TRIGGER IF EXISTS `subjects_ai_auto_enroll`');
        } catch (\Exception $e) {
            // Ignore errors - trigger might not exist or database doesn't support it
        }

        // If teacher_user_id is provided and user is admin, use it; otherwise use authenticated user
        $teacherId = null;
        if ($auth->role === 'admin' && isset($data['teacher_user_id']) && $data['teacher_user_id']) {
            // Verify the selected user is a teacher
            $teacher = DB::table('users')->where('id', $data['teacher_user_id'])->where('role', 'teacher')->first();
            if (!$teacher) {
                return response()->json(['ok' => false, 'message' => 'Selected user is not a teacher'], 422);
            }
            $teacherId = $data['teacher_user_id'];
        } else {
            // For teachers or if no teacher_user_id provided, use authenticated user
            $teacherId = $auth->id;
        }

        // Check if exact same subject (code + name + course + section) exists
        $exists = DB::table('subjects')
            ->where('code', $data['code'])
            ->where('name', $data['name'])
            ->where('course', $data['course'])
            ->where('section', $data['section'])
            ->exists();
        if ($exists) {
            return response()->json(['ok' => false, 'message' => 'This exact subject already exists for this course/section'], 422);
        }

        $id = DB::table('subjects')->insertGetId([
            'code' => $data['code'],
            'name' => $data['name'],
            'course' => $data['course'],
            'section' => $data['section'],
            'teacher_user_id' => $teacherId,
            'created_at' => now(),
            'updated_at' => now(),
        ]);

        // Return subject with teacher name
        $subject = DB::table('subjects')
            ->leftJoin('users', 'subjects.teacher_user_id', '=', 'users.id')
            ->select(
                'subjects.id',
                'subjects.code',
                'subjects.name',
                'subjects.course',
                'subjects.section',
                'subjects.teacher_user_id',
                'users.full_name as teacher_name',
                'subjects.created_at'
            )
            ->where('subjects.id', $id)
            ->first();

        return response()->json(['ok' => true, 'data' => $subject], 201);
    }

    /**
     * Show a subject's active class roster with per-student attendance summaries and schedules.
     *
     * HOW IT WORKS:
     * 1. Enforces subject access via assertSubjectAccess().
     * 2. Aggregates `attendance_logs` by student_id to compute present/late/absent counts.
     * 3. Loads active enrolled students joined with `users` and `student_profiles` (sorted A–Z),
     *    attaches each student's `attendance_summary`, and returns the roster alongside active schedules.
     */
    public function show(int $id)
    {
        $auth = $this->ensureTeacherOrAdmin();
        $this->assertSubjectAccess($id, $auth);

        // Get attendance summary per student for this subject
        $attendance = DB::table('attendance_logs')
            ->select(
                'student_id',
                DB::raw("SUM(CASE WHEN status = 'present' THEN 1 ELSE 0 END) as present"),
                DB::raw("SUM(CASE WHEN status = 'late' THEN 1 ELSE 0 END) as late"),
                DB::raw("SUM(CASE WHEN status = 'absent' THEN 1 ELSE 0 END) as absent")
            )
            ->where('subject_id', $id)
            ->groupBy('student_id')
            ->get()
            ->keyBy('student_id');

        // Get enrolled students for this subject
        $rawStudents = DB::table('subject_enrollments as se')
            ->join('users as u', 'u.id', '=', 'se.student_id')
            ->leftJoin('student_profiles as sp', 'sp.user_id', '=', 'u.id')
            ->select(
                'u.id',
                'u.full_name',
                'u.email',
                'u.is_active',
                'sp.student_number',
                'sp.section',
                'sp.course',
                'sp.profile_picture',
                'se.enrolled_at',
                'se.status'
            )
            ->where('se.subject_id', $id)
            ->where('se.status', 'active')
            ->orderBy('u.full_name', 'asc')
            ->get();

        // Load each student's latest PC login session for today (matches Students Time-In / Out logic)
        $todayPcSessions = collect();
        $studentIds = $rawStudents->pluck('id')->all();
        if (!empty($studentIds) && Schema::hasTable('monitoring_sessions')) {
            // Start of today in Asia/Manila converted to UTC to match stored timestamps
            $dayStart = now('Asia/Manila')->startOfDay()->utc();
            $hasDeviceInfo = Schema::hasColumn('monitoring_sessions', 'device_info');
            $hasComputerName = Schema::hasColumn('monitoring_sessions', 'computer_name');

            $selectCols = ['student_user_id', 'session_start', 'is_active'];
            if ($hasDeviceInfo) {
                $selectCols[] = 'device_info';
            }
            if ($hasComputerName) {
                $selectCols[] = 'computer_name';
            }

            $rows = DB::table('monitoring_sessions')
                ->whereIn('student_user_id', $studentIds)
                ->where(function ($q) use ($dayStart) {
                    $q->where('session_start', '>=', $dayStart)
                        ->orWhere('session_end', '>=', $dayStart)
                        ->orWhere(function ($active) {
                            $active->where('is_active', true)
                                ->where('updated_at', '>=', now()->subSeconds(90));
                        });
                })
                ->orderByDesc('session_start')
                ->select($selectCols)
                ->get();

            foreach ($rows as $sess) {
                if ($todayPcSessions->has($sess->student_user_id)) {
                    continue; // Keep only the latest session today per student
                }
                $deviceInfo = null;
                if ($hasDeviceInfo && $sess->device_info !== null && $sess->device_info !== '') {
                    $deviceInfo = is_string($sess->device_info)
                        ? json_decode($sess->device_info, true)
                        : (array) $sess->device_info;
                }
                $desktop = is_array($deviceInfo) && isset($deviceInfo['desktop']) && is_array($deviceInfo['desktop'])
                    ? $deviceInfo['desktop']
                    : [];
                $pinReady = $desktop['monitoring_ready_at'] ?? null;
                $timeInIso = is_string($pinReady) && $pinReady !== ''
                    ? $pinReady
                    : Carbon::parse($sess->session_start)->toIso8601String();

                $todayPcSessions->put($sess->student_user_id, [
                    'time_in' => $timeInIso,
                    'computer_name' => $hasComputerName ? ($sess->computer_name ?? null) : null,
                ]);
            }
        }

        $enrolledStudents = $rawStudents->map(function ($row) use ($attendance, $todayPcSessions) {
                $summary = $attendance->get($row->id);
                $present = (int) ($summary->present ?? 0);
                $late = (int) ($summary->late ?? 0);
                $absent = (int) ($summary->absent ?? 0);
                $pcSession = $todayPcSessions->get($row->id);

                $row->attendance_summary = [
                    'present' => $present,
                    'late' => $late,
                    'absent' => $absent,
                ];
                $row->today_pc_login_at = $pcSession['time_in'] ?? null;
                $row->today_pc_computer_name = $pcSession['computer_name'] ?? null;
                return $row;
            });

        return response()->json([
            'ok' => true,
            'data' => $enrolledStudents,
            'schedules' => $this->getSubjectSchedules($id),
        ]);
    }

    /**
     * Enroll a single student into a subject.
     *
     * HOW IT WORKS:
     * Confirms subject access, validates `student_id` belongs to a user with role `'student'`,
     * rejects duplicate active enrollments (422), and inserts an active row into `subject_enrollments`.
     */
    public function enrollStudent(Request $request, int $subjectId)
    {
        $auth = $this->ensureTeacherOrAdmin();

        // Get the subject
        $subject = DB::table('subjects')->where('id', $subjectId)->first();
        if (!$subject) {
            return response()->json(['ok' => false, 'message' => 'Subject not found'], 404);
        }

        // If user is a teacher, verify they are assigned to this subject
        if ($auth->role === 'teacher' && $subject->teacher_user_id != $auth->id) {
            return response()->json(['ok' => false, 'message' => 'Unauthorized'], 403);
        }

        $data = $request->validate([
            'student_id' => ['required', 'integer', 'exists:users,id'],
        ]);

        // Verify the student exists and is a student
        $student = DB::table('users')->where('id', $data['student_id'])->where('role', 'student')->first();
        if (!$student) {
            return response()->json(['ok' => false, 'message' => 'Student not found'], 404);
        }

        // Check if already enrolled
        $exists = DB::table('subject_enrollments')
            ->where('subject_id', $subjectId)
            ->where('student_id', $data['student_id'])
            ->where('status', 'active')
            ->exists();

        if ($exists) {
            return response()->json(['ok' => false, 'message' => 'Student is already enrolled'], 422);
        }

        // Enroll the student
        DB::table('subject_enrollments')->insert([
            'subject_id' => $subjectId,
            'student_id' => $data['student_id'],
            'enrolled_at' => now(),
            'status' => 'active',
            'created_at' => now(),
            'updated_at' => now(),
        ]);

        return response()->json(['ok' => true, 'message' => 'Student enrolled successfully']);
    }

    /**
     * Bulk-enroll multiple students into a subject in a single batch insert.
     *
     * HOW IT WORKS:
     * 1. Verifies subject access and validates `student_ids` is a non-empty array of user IDs.
     * 2. Confirms every submitted ID has role `'student'` (rejects the batch with 422 if any are invalid).
     * 3. Diffs against existing active enrollments to skip already-enrolled students, inserts
     *    only the remaining records in bulk, and returns `enrolled_count` and `skipped_count`.
     */
    public function enrollAllStudents(Request $request, int $subjectId)
    {
        $auth = $this->ensureTeacherOrAdmin();

        // Get the subject
        $subject = DB::table('subjects')->where('id', $subjectId)->first();
        if (!$subject) {
            return response()->json(['ok' => false, 'message' => 'Subject not found'], 404);
        }

        // If user is a teacher, verify they are assigned to this subject
        if ($auth->role === 'teacher' && $subject->teacher_user_id != $auth->id) {
            return response()->json(['ok' => false, 'message' => 'Unauthorized'], 403);
        }

        $data = $request->validate([
            'student_ids' => ['required', 'array', 'min:1'],
            'student_ids.*' => ['required', 'integer', 'exists:users,id'],
        ]);

        // Verify all students exist and are students
        $students = DB::table('users')
            ->whereIn('id', $data['student_ids'])
            ->where('role', 'student')
            ->pluck('id')
            ->toArray();

        if (count($students) !== count($data['student_ids'])) {
            return response()->json(['ok' => false, 'message' => 'One or more students not found or invalid'], 422);
        }

        // Get already enrolled students
        $enrolledIds = DB::table('subject_enrollments')
            ->where('subject_id', $subjectId)
            ->whereIn('student_id', $data['student_ids'])
            ->where('status', 'active')
            ->pluck('student_id')
            ->toArray();

        // Filter out already enrolled students
        $toEnroll = array_diff($data['student_ids'], $enrolledIds);

        if (empty($toEnroll)) {
            return response()->json([
                'ok' => true,
                'message' => 'All students are already enrolled',
                'enrolled_count' => 0,
                'skipped_count' => count($enrolledIds)
            ]);
        }

        // Enroll all students in bulk
        $now = now();
        $enrollments = [];
        foreach ($toEnroll as $studentId) {
            $enrollments[] = [
                'subject_id' => $subjectId,
                'student_id' => $studentId,
                'enrolled_at' => $now,
                'status' => 'active',
                'created_at' => $now,
                'updated_at' => $now,
            ];
        }

        DB::table('subject_enrollments')->insert($enrollments);

        return response()->json([
            'ok' => true,
            'message' => count($toEnroll) . ' student(s) enrolled successfully',
            'enrolled_count' => count($toEnroll),
            'skipped_count' => count($enrolledIds)
        ]);
    }

    /**
     * Remove a student's enrollment from a subject.
     *
     * HOW IT WORKS:
     * Verifies subject access and deletes the matching row from `subject_enrollments`
     * (returns 404 if the student was not enrolled).
     */
    public function unenrollStudent(Request $request, int $subjectId, int $studentId)
    {
        $auth = $this->ensureTeacherOrAdmin();

        // Get the subject
        $subject = DB::table('subjects')->where('id', $subjectId)->first();
        if (!$subject) {
            return response()->json(['ok' => false, 'message' => 'Subject not found'], 404);
        }

        // If user is a teacher, verify they are assigned to this subject
        if ($auth->role === 'teacher' && $subject->teacher_user_id != $auth->id) {
            return response()->json(['ok' => false, 'message' => 'Unauthorized'], 403);
        }

        // Remove enrollment (soft delete by setting status to inactive, or hard delete)
        $deleted = DB::table('subject_enrollments')
            ->where('subject_id', $subjectId)
            ->where('student_id', $studentId)
            ->delete();

        if (!$deleted) {
            return response()->json(['ok' => false, 'message' => 'Enrollment not found'], 404);
        }

        return response()->json(['ok' => true, 'message' => 'Student unenrolled successfully']);
    }

    /**
     * Manually record or override today's attendance status for an enrolled student.
     *
     * HOW IT WORKS:
     * 1. Verifies subject access, validates status (`present`, `late`, `absent`) and optional `reason`,
     *    and confirms active enrollment.
     * 2. Performs a daily upsert on `attendance_logs` keyed by `(subject_id, student_id, today)`:
     *    updates existing logs or inserts a new one with `source = 'manual'` and `marked_by_user_id`.
     */
    public function recordAttendance(Request $request, int $subjectId)
    {
        $auth = $this->ensureTeacherOrAdmin();

        // Verify subject exists and belongs to this teacher/admin context
        $subject = DB::table('subjects')->where('id', $subjectId)->first();
        if (!$subject) {
            return response()->json(['ok' => false, 'message' => 'Subject not found'], 404);
        }

        if ($auth->role === 'teacher' && $subject->teacher_user_id != $auth->id) {
            return response()->json(['ok' => false, 'message' => 'Unauthorized'], 403);
        }

        $data = $request->validate([
            'student_id' => ['required', 'integer', 'exists:users,id'],
            'status' => ['required', 'in:present,late,absent'],
            'reason' => ['nullable', 'string', 'max:255'],
        ]);

        // Ensure student is actually enrolled in this subject
        $enrolled = DB::table('subject_enrollments')
            ->where('subject_id', $subjectId)
            ->where('student_id', $data['student_id'])
            ->where('status', 'active')
            ->exists();

        if (!$enrolled) {
            return response()->json(['ok' => false, 'message' => 'Student is not enrolled in this subject'], 422);
        }

        $today = now()->toDateString();

        // Upsert: if a log exists for today, update status; otherwise insert a new one
        $existing = DB::table('attendance_logs')
            ->where('subject_id', $subjectId)
            ->where('student_id', $data['student_id'])
            ->where('attendance_date', $today)
            ->first();

        if ($existing) {
            DB::table('attendance_logs')
                ->where('id', $existing->id)
                ->update([
                    'status' => $data['status'],
                    'source' => 'manual',
                    'marked_by_user_id' => $auth->id,
                    'mark_reason' => $data['reason'] ?? null,
                    'scanned_at' => now(),
                    'updated_at' => now(),
                ]);
        } else {
            DB::table('attendance_logs')->insert([
                'subject_id' => $subjectId,
                'student_id' => $data['student_id'],
                'teacher_user_id' => $auth->id,
                'marked_by_user_id' => $auth->id,
                'status' => $data['status'],
                'source' => 'manual',
                'mark_reason' => $data['reason'] ?? null,
                'attendance_date' => $today,
                'scanned_at' => now(),
                'created_at' => now(),
                'updated_at' => now(),
            ]);
        }

        return response()->json([
            'ok' => true,
            'message' => 'Attendance updated successfully',
        ]);
    }

    /**
     * Edit an existing historical attendance record by ID.
     *
     * HOW IT WORKS:
     * Confirms subject access, active enrollment, and that `$recordId` belongs to the given
     * `(subjectId, studentId)` pair; updates the record's status, optional `mark_reason`,
     * sets `source = 'manual'`, and records the modifying user in `marked_by_user_id`.
     */
    public function updateAttendanceRecord(Request $request, int $subjectId, int $studentId, int $recordId)
    {
        $auth = $this->ensureTeacherOrAdmin();

        // Verify subject exists and belongs to this teacher/admin context
        $subject = DB::table('subjects')->where('id', $subjectId)->first();
        if (!$subject) {
            return response()->json(['ok' => false, 'message' => 'Subject not found'], 404);
        }

        if ($auth->role === 'teacher' && $subject->teacher_user_id != $auth->id) {
            return response()->json(['ok' => false, 'message' => 'Unauthorized'], 403);
        }

        // Verify student is enrolled in this subject
        $enrolled = DB::table('subject_enrollments')
            ->where('subject_id', $subjectId)
            ->where('student_id', $studentId)
            ->where('status', 'active')
            ->exists();

        if (!$enrolled) {
            return response()->json(['ok' => false, 'message' => 'Student is not enrolled in this subject'], 422);
        }

        // Verify the attendance record exists and belongs to this student and subject
        $record = DB::table('attendance_logs')
            ->where('id', $recordId)
            ->where('subject_id', $subjectId)
            ->where('student_id', $studentId)
            ->first();

        if (!$record) {
            return response()->json(['ok' => false, 'message' => 'Attendance record not found'], 404);
        }

        $data = $request->validate([
            'status' => ['required', 'in:present,late,absent'],
            'reason' => ['nullable', 'string', 'max:255'],
        ]);

        // Update the attendance record
        DB::table('attendance_logs')
            ->where('id', $recordId)
            ->update([
                'status' => $data['status'],
                'source' => 'manual',
                'marked_by_user_id' => $auth->id,
                'mark_reason' => $data['reason'] ?? null,
                'updated_at' => now(),
            ]);

        return response()->json([
            'ok' => true,
            'message' => 'Attendance record updated successfully',
        ]);
    }

    /**
     * Retrieve the full attendance log history for an enrolled student in a specific subject.
     *
     * HOW IT WORKS:
     * Validates subject ownership and active enrollment, fetches all `attendance_logs` for the
     * student ordered newest first, and formats dates/timestamps for the teacher UI.
     */
    public function getStudentAttendanceHistory(Request $request, int $subjectId, int $studentId)
    {
        $auth = $this->ensureTeacherOrAdmin();

        // Verify subject exists and belongs to this teacher/admin context
        $subject = DB::table('subjects')->where('id', $subjectId)->first();
        if (!$subject) {
            return response()->json(['ok' => false, 'message' => 'Subject not found'], 404);
        }

        if ($auth->role === 'teacher' && $subject->teacher_user_id != $auth->id) {
            return response()->json(['ok' => false, 'message' => 'Unauthorized'], 403);
        }

        // Verify student is enrolled in this subject
        $enrolled = DB::table('subject_enrollments')
            ->where('subject_id', $subjectId)
            ->where('student_id', $studentId)
            ->where('status', 'active')
            ->exists();

        if (!$enrolled) {
            return response()->json(['ok' => false, 'message' => 'Student is not enrolled in this subject'], 422);
        }

        // Get attendance logs for this student in this subject
        $logs = DB::table('attendance_logs')
            ->where('subject_id', $subjectId)
            ->where('student_id', $studentId)
            ->orderBy('attendance_date', 'desc')
            ->orderBy('scanned_at', 'desc')
            ->get()
            ->map(function ($row) {
                return [
                    'id' => $row->id,
                    'date' => $row->attendance_date,
                    'status' => $row->status,
                    'source' => $row->source ?? 'manual',
                    'mark_reason' => $row->mark_reason ?? null,
                    'scanned_at' => $row->scanned_at ? date('Y-m-d H:i:s', strtotime($row->scanned_at)) : null,
                    'scanned_at_time' => $row->scanned_at ? date('H:i:s', strtotime($row->scanned_at)) : null,
                    'created_at' => $row->created_at ? date('Y-m-d H:i:s', strtotime($row->created_at)) : null,
                ];
            });

        return response()->json([
            'ok' => true,
            'data' => $logs,
        ]);
    }

    /**
     * Replace all weekly class schedule slots for a subject atomically.
     *
     * HOW IT WORKS:
     * 1. Verifies subject access and ensures `subject_schedules` table exists (503 if unmigrated).
     * 2. Validates each schedule slot's `day_of_week` (0–6), `start_time`/`end_time` (`H:i`),
     *    `late_grace_minutes` (0–120, default 15), and checks `end_time > start_time`.
     * 3. Inside a DB transaction, deletes existing schedules for the subject and bulk-inserts
     *    the new slots (appending `:00` seconds for SQL TIME columns), then returns active slots.
     */
    public function upsertSchedules(Request $request, int $subjectId)
    {
        $auth = $this->ensureTeacherOrAdmin();
        $this->assertSubjectAccess($subjectId, $auth);

        if (! Schema::hasTable('subject_schedules')) {
            return response()->json([
                'ok' => false,
                'message' => 'Schedule tables are missing. Run: php artisan migrate',
            ], 503);
        }

        $data = $request->validate([
            'schedules' => ['required', 'array'],
            'schedules.*.day_of_week' => ['required', 'integer', 'between:0,6'],
            'schedules.*.start_time' => ['required', 'date_format:H:i'],
            'schedules.*.end_time' => ['required', 'date_format:H:i'],
            'schedules.*.late_grace_minutes' => ['nullable', 'integer', 'min:0', 'max:120'],
            'schedules.*.is_active' => ['nullable', 'boolean'],
        ]);

        foreach ($data['schedules'] as $slot) {
            if (($slot['end_time'] ?? '') <= ($slot['start_time'] ?? '')) {
                return response()->json([
                    'ok' => false,
                    'message' => 'Schedule end_time must be after start_time',
                ], 422);
            }
        }

        DB::transaction(function () use ($subjectId, $data) {
            DB::table('subject_schedules')->where('subject_id', $subjectId)->delete();
            $rows = [];
            foreach ($data['schedules'] as $schedule) {
                $rows[] = [
                    'subject_id' => $subjectId,
                    'day_of_week' => (int) $schedule['day_of_week'],
                    'start_time' => $schedule['start_time'] . ':00',
                    'end_time' => $schedule['end_time'] . ':00',
                    'late_grace_minutes' => (int) ($schedule['late_grace_minutes'] ?? 15),
                    'is_active' => array_key_exists('is_active', $schedule) ? (bool) $schedule['is_active'] : true,
                    'created_at' => now(),
                    'updated_at' => now(),
                ];
            }
            if (! empty($rows)) {
                DB::table('subject_schedules')->insert($rows);
            }
        });

        return response()->json([
            'ok' => true,
            'message' => 'Subject schedules saved successfully',
            'data' => $this->getSubjectSchedules($subjectId),
        ]);
    }

    /**
     * Delete a subject by ID.
     *
     * HOW IT WORKS:
     * Verifies the caller is a teacher or admin and deletes the record from `subjects`
     * (returns 404 if no row was affected).
     */
    public function destroy(int $id)
    {
        $this->ensureTeacherOrAdmin();
        $deleted = DB::table('subjects')->where('id', $id)->delete();
        if (!$deleted)
            return response()->json(['ok' => false, 'message' => 'Not found'], 404);
        return response()->json(['ok' => true]);
    }
}
