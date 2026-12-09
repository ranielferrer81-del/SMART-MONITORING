/**
 * components/teacher_dashboard/sections/AttendanceSection.js
 * ----------------------------------------------------------
 * Dedicated daily attendance workspace for professors inside `TeacherDashboard`.
 *
 * Role in the system:
 * - Lets teachers choose one of their assigned subjects, see which enrolled students are
 *   currently "Active in lab" along with what time they logged into a lab PC, view aggregate
 *   Present/Late/Absent counters, mark attendance, and open each student's attendance history.
 */
import React, { useMemo, useState } from 'react';

// Format an ISO timestamp into a clean local clock time (e.g., 9:05 AM)
function formatPcLoginTime(iso) {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/**
 * AttendanceSection component.
 * Props are supplied by `TeacherDashboard` (subjects, enrolled roster, live presence callbacks,
 * and `onMarkAttendance` / `onOpenHistory` handlers).
 */
export default function AttendanceSection({
  subjects,
  loadingSubjects,
  selectedSubject,
  enrolledStudents,
  loadingStudents,
  onSelectSubject,
  onMarkAttendance,
  onOpenHistory,
  isStudentOnline,
  getOnlineStudentInfo,
}) {
  const [savingStudentId, setSavingStudentId] = useState(null);
  const [statusMessage, setStatusMessage] = useState('');

  const checkOnline = (studentId) =>
    typeof isStudentOnline === 'function' ? isStudentOnline(studentId) : false;

  const onlineInfoFor = (studentId) =>
    typeof getOnlineStudentInfo === 'function' ? getOnlineStudentInfo(studentId) : null;

  /**
   * Sorts enrolled students so students currently online in the lab appear at the top,
   * then alphabetically by full name within each group.
   */
  const sortedStudents = useMemo(() => {
    const list = [...(enrolledStudents || [])];
    list.sort((a, b) => {
      const aOn = checkOnline(a.id) ? 1 : 0;
      const bOn = checkOnline(b.id) ? 1 : 0;
      if (bOn !== aOn) return bOn - aOn;
      return String(a.full_name || '').localeCompare(String(b.full_name || ''));
    });
    return list;
  }, [enrolledStudents, isStudentOnline]);

  /** Counts how many students enrolled in the selected subject are currently active in the lab. */
  const onlineInClassCount = useMemo(
    () => (enrolledStudents || []).filter((s) => checkOnline(s.id)).length,
    [enrolledStudents, isStudentOnline]
  );

  /** Sums historical Present, Late, and Absent counts across all enrolled students in the selected subject. */
  const attendanceCounts = useMemo(() => {
    const base = { present: 0, late: 0, absent: 0 };
    (enrolledStudents || []).forEach((student) => {
      const summary = student.attendance_summary || {};
      base.present += Number(summary.present) || 0;
      base.late += Number(summary.late) || 0;
      base.absent += Number(summary.absent) || 0;
    });
    return base;
  }, [enrolledStudents]);

  /** Submits an attendance status (`present`, `late`, `absent`) for `studentId`. */
  const handleMark = async (studentId, status) => {
    setSavingStudentId(studentId);
    setStatusMessage('');
    const result = await onMarkAttendance(studentId, status, null);
    if (!result?.ok) {
      setStatusMessage(result?.error || 'Failed to update attendance');
    } else {
      setStatusMessage('Attendance updated.');
    }
    setSavingStudentId(null);
  };

  return (
    <div className="space-y-6">
      <div className="rounded-2xl border border-rose-200/60 bg-white/75 p-4 shadow-sm dark:border-rose-800/40 dark:bg-slate-900/50">
        <h3 className="text-lg font-semibold text-slate-800 dark:text-slate-100">Attendance Workspace</h3>
        <p className="mt-1 text-xs text-slate-600 dark:text-slate-300">
          Choose a subject, then mark present/late/absent. Students logged in on a lab PC show as{' '}
          <span className="font-semibold text-red-600 dark:text-red-400">Active in lab</span> (updates every
          few seconds).
        </p>
        <div className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-center">
          <select
            value={selectedSubject?.id || ''}
            onChange={(e) => onSelectSubject(Number(e.target.value))}
            className="w-full rounded-lg border border-slate-300 bg-white/90 px-3 py-2.5 text-sm dark:border-slate-700 dark:bg-slate-900/60 dark:text-slate-100 sm:max-w-md"
            disabled={loadingSubjects}
          >
            <option value="">{loadingSubjects ? 'Loading subjects...' : 'Select a subject'}</option>
            {(subjects || []).map((subject) => (
              <option key={subject.id} value={subject.id}>
                {subject.name} ({subject.code}) - {subject.section}
              </option>
            ))}
          </select>
          {selectedSubject && (
            <span className="rounded-lg bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-700 dark:bg-rose-900/30 dark:text-rose-200">
              {selectedSubject.course} | {selectedSubject.section}
            </span>
          )}
        </div>
      </div>

      {selectedSubject && !loadingStudents && (
        <div className="rounded-xl border border-red-200/80 bg-red-50/80 px-4 py-3 dark:border-red-800/50 dark:bg-red-950/30">
          <div className="flex flex-wrap items-center gap-3">
            <span className="relative flex h-2.5 w-2.5">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-red-400 opacity-75" />
              <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-red-500" />
            </span>
            <p className="text-sm font-semibold text-red-900 dark:text-red-100">
              {onlineInClassCount} of {(enrolledStudents || []).length} enrolled{' '}
              {onlineInClassCount === 1 ? 'student is' : 'students are'} active in the lab right now
            </p>
            <span className="text-xs text-red-800/80 dark:text-red-300/80">
              (Desktop app + monitoring session)
            </span>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="rounded-xl border border-red-200 bg-red-50/70 p-3 dark:border-red-800/40 dark:bg-red-900/20">
          <p className="text-xs uppercase tracking-wide text-red-700 dark:text-red-300">Present</p>
          <p className="text-2xl font-bold text-red-800 dark:text-red-200">{attendanceCounts.present}</p>
        </div>
        <div className="rounded-xl border border-rose-200 bg-rose-50/70 p-3 dark:border-rose-800/40 dark:bg-rose-900/20">
          <p className="text-xs uppercase tracking-wide text-rose-700 dark:text-rose-300">Late</p>
          <p className="text-2xl font-bold text-rose-800 dark:text-rose-200">{attendanceCounts.late}</p>
        </div>
        <div className="rounded-xl border border-rose-200 bg-rose-50/70 p-3 dark:border-rose-800/40 dark:bg-rose-900/20">
          <p className="text-xs uppercase tracking-wide text-rose-700 dark:text-rose-300">Absent</p>
          <p className="text-2xl font-bold text-rose-800 dark:text-rose-200">{attendanceCounts.absent}</p>
        </div>
      </div>

      {statusMessage && (
        <div className="rounded-lg border border-slate-200 bg-white/70 px-3 py-2 text-sm text-slate-700 dark:border-slate-700 dark:bg-slate-900/40 dark:text-slate-200">
          {statusMessage}
        </div>
      )}

      <div className="overflow-x-auto rounded-2xl border border-slate-200 bg-white/50 dark:border-slate-700 dark:bg-slate-900/40">
        <table className="min-w-full divide-y divide-slate-200 dark:divide-slate-700">
          <thead className="bg-slate-100/60 dark:bg-slate-800/50">
            <tr>
              <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wide text-slate-700 dark:text-slate-300">
                Student
              </th>
              <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wide text-slate-700 dark:text-slate-300">
                Lab status
              </th>
              <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wide text-slate-700 dark:text-slate-300">
                Email
              </th>
              <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wide text-slate-700 dark:text-slate-300">
                PC Login Time
              </th>
              <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wide text-slate-700 dark:text-slate-300">
                Actions
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200/70 dark:divide-slate-700/60">
            {!selectedSubject ? (
              <tr>
                <td className="px-4 py-10 text-center text-sm text-slate-500 dark:text-slate-400" colSpan={5}>
                  Select a subject to begin.
                </td>
              </tr>
            ) : loadingStudents ? (
              <tr>
                <td className="px-4 py-10 text-center text-sm text-slate-500 dark:text-slate-400" colSpan={5}>
                  Loading students...
                </td>
              </tr>
            ) : (enrolledStudents || []).length === 0 ? (
              <tr>
                <td className="px-4 py-10 text-center text-sm text-slate-500 dark:text-slate-400" colSpan={5}>
                  No enrolled students found for this subject.
                </td>
              </tr>
            ) : (
              sortedStudents.map((student) => {
                const online = checkOnline(student.id);
                const onlineMeta = onlineInfoFor(student.id);
                // Prefer live session login time when active in lab, otherwise show today's latest PC login
                const liveLoginIso =
                  onlineMeta?.desktop_telemetry?.monitoring_ready_at ||
                  onlineMeta?.monitoring_session_start ||
                  null;
                const pcLoginIso = online ? (liveLoginIso || student.today_pc_login_at) : student.today_pc_login_at;
                const pcLoginLabel = formatPcLoginTime(pcLoginIso);
                return (
                  <tr
                    key={student.id}
                    className={
                      online
                        ? 'bg-red-50/50 hover:bg-red-50/80 dark:bg-red-950/20 dark:hover:bg-red-950/30'
                        : 'hover:bg-slate-50/60 dark:hover:bg-slate-800/30'
                    }
                  >
                    <td className="px-4 py-3 text-sm font-medium text-slate-800 dark:text-slate-100">
                      {student.full_name || '-'}
                    </td>
                    <td className="px-4 py-3">
                      {online ? (
                        <div className="flex flex-col gap-0.5">
                          <span className="inline-flex w-fit items-center gap-1.5 rounded-full bg-red-100 px-2.5 py-1 text-xs font-semibold text-red-800 dark:bg-red-900/50 dark:text-red-200">
                            <span className="h-1.5 w-1.5 rounded-full bg-red-500" />
                            Active in lab
                          </span>
                          {onlineMeta?.laboratory_room && (
                            <span className="text-[11px] text-slate-600 dark:text-slate-400">
                              {onlineMeta.laboratory_room}
                              {onlineMeta.computer_name ? ` · ${onlineMeta.computer_name}` : ''}
                            </span>
                          )}
                        </div>
                      ) : (
                        <span className="text-xs font-medium text-slate-400 dark:text-slate-500">Not in lab</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-sm text-slate-700 dark:text-slate-200">{student.email || '-'}</td>
                    <td className="px-4 py-3">
                      {pcLoginLabel ? (
                        <div className="flex flex-col gap-0.5">
                          <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-slate-800 dark:text-slate-100">
                            <svg className="h-3.5 w-3.5 text-red-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                strokeWidth={2}
                                d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"
                              />
                            </svg>
                            {pcLoginLabel}
                          </span>
                          {!online && (
                            <span className="text-[11px] text-slate-500 dark:text-slate-400">
                              Earlier today{student.today_pc_computer_name ? ` · ${student.today_pc_computer_name}` : ''}
                            </span>
                          )}
                        </div>
                      ) : (
                        <span className="text-xs font-medium text-slate-400 dark:text-slate-500">Not logged in</span>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={() => handleMark(student.id, 'present')}
                          disabled={savingStudentId === student.id}
                          className="rounded-md bg-red-600 px-2.5 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
                        >
                          Present
                        </button>
                        <button
                          type="button"
                          onClick={() => handleMark(student.id, 'late')}
                          disabled={savingStudentId === student.id}
                          className="rounded-md bg-rose-500 px-2.5 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
                        >
                          Late
                        </button>
                        <button
                          type="button"
                          onClick={() => handleMark(student.id, 'absent')}
                          disabled={savingStudentId === student.id}
                          className="rounded-md bg-rose-600 px-2.5 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
                        >
                          Absent
                        </button>
                        <button
                          type="button"
                          onClick={() => onOpenHistory(student)}
                          className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 dark:border-slate-700 dark:bg-slate-900/60 dark:text-slate-200"
                        >
                          History
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}


