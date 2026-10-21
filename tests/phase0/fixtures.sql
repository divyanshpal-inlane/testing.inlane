-- Synthetic identifiers/data only; loaded exclusively in network=none clone.
INSERT INTO auth.users(id,phone,role) VALUES('00000000-0000-4000-8000-000000000001','910000000001','authenticated');
INSERT INTO public."Admin"(id,phone,name,is_super_admin,is_admin) VALUES('00000000-0000-4000-8000-000000000001','910000000001','Phase0 synthetic admin',true,true);
INSERT INTO public."Courses"(id,name,total_lessons,enabled) VALUES('00000000-0000-4000-8000-000000000010','Phase0 synthetic course',2,true);
INSERT INTO public."Lesson"(id,course_id,number,duration) VALUES
 ('00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000010',1,60),
 ('00000000-0000-4000-8000-000000000012','00000000-0000-4000-8000-000000000010',2,60);
INSERT INTO public."Learner"(id,phone,name,enabled,address_lat,address_lng) VALUES('00000000-0000-4000-8000-000000000020','910000000002','Phase0 synthetic learner',true,12.97,77.59);
-- Explicit per-lesson access for these synthetic coverage fixtures; enrollment
-- payment_status alone is not proof that a particular lesson is unlocked.
INSERT INTO public.enrollment(id,learner_id,course_id,status,payment_status,vehicle_type,unlocked_lessons) VALUES('00000000-0000-4000-8000-000000000030','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000010','active','half_paid','four_wheeler',ARRAY[1,2]);
INSERT INTO public."Instructor"(id_instructor,name,phone,enabled,status,car_make,car_mode,latitude,longitude) VALUES
 ('00000000-0000-4000-8000-000000000040','Phase0 source','910000000003',true,'active','manual','synthetic',12.97,77.59),
 ('00000000-0000-4000-8000-000000000041','Phase0 replacement','910000000004',true,'active','manual','synthetic',12.97,77.59);
INSERT INTO public.instructor_service_zones(instructor_id,kind,coordinates,is_rough) VALUES('00000000-0000-4000-8000-000000000041','polygon','[{"lat":12.9,"lng":77.5},{"lat":13,"lng":77.5},{"lat":13,"lng":77.7},{"lat":12.9,"lng":77.7},{"lat":12.9,"lng":77.5}]',false);
INSERT INTO public.app_settings(key,value) VALUES('booking_flow','{"enabled":true,"slot_start":"06:00","slot_end":"21:00","grid_minutes":30,"instructor_gap_minutes":30,"booking_days_ahead":10,"view_days_ahead":10}') ON CONFLICT(key) DO UPDATE SET value=excluded.value;
-- Low historical IDs prove that the universal claim guard covers legacy IDs.
INSERT INTO public."Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative") VALUES
 (100,'00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000040','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000030','2035-05-15','09:00','10:00','booked',false);
