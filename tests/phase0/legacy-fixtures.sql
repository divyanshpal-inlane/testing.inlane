-- Existing synthetic anomalies must survive installation, not be 'repaired'.
-- This file is run only in a disposable network-disabled schema clone.
INSERT INTO public."Instructor"(id_instructor,name,phone,enabled,status)
 VALUES('00000000-0000-4000-8000-000000000099','Phase0 legacy synthetic','910000000099',true,'active');
INSERT INTO public."Schedule"(id,instructor_id,date,start_time,end_time,status,"isTentative") VALUES
 (91,'00000000-0000-4000-8000-000000000099','2020-01-01','09:00','10:00','completed',true),
 (92,'00000000-0000-4000-8000-000000000099','2020-01-01','09:30','10:30','completed',true);
